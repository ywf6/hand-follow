import argparse
import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
from secrets import compare_digest, token_hex
import struct
from threading import Lock, Thread
from time import monotonic, sleep
from urllib.parse import urlsplit
import webbrowser

import serial
from serial.tools import list_ports


WEB = Path(__file__).parent / "web"
# Device order: little, ring, middle, index, thumb flexion, thumb opposition.
OPEN = (1690, 1690, 1690, 1690, 1330, 1520)
CLOSED = (1050, 1050, 1050, 1050, 1150, 950)
LIMITS = ((900, 1740),) * 4 + ((1100, 1350), (600, 1800))
COMMAND_INTERVAL = 0.040
SLEW_RATE = 1250  # tenths of a degree per second
MAX_LEAD = (135, 135, 135, 135, 85, 135)  # max distance ahead of the measured angle
DEADBAND = (12, 12, 12, 12, 8, 12)
MOTION_SPEED = 2000
TIMEOUT = 0.45
ANGLE_SET, FORCE, SPEED, ANGLE_ACT, MODE, EMERGENCY_STOP = 1040, 1046, 1052, 1064, 1100, 1131


def packet(device_id, function, address, payload):
    body = bytes((device_id, 3 + len(payload), function)) + struct.pack("<H", address) + payload
    return b"\xeb\x90" + body + bytes((sum(body) & 0xff,))


class InspireSerial:
    def __init__(self, port, device_id, baudrate):
        self.serial = serial.Serial(port, baudrate, timeout=0.18, write_timeout=0.18)
        self.device_id = device_id

    def exchange(self, function, address, payload, expected):
        port = self.serial
        port.reset_input_buffer()
        port.write(packet(self.device_id, function, address, payload))
        frame = port.read(8 + expected)
        prefix = bytes((0x90, 0xeb, self.device_id, 3 + expected, function)) + struct.pack("<H", address)
        if not frame:
            raise OSError("灵巧手无应答。请检查供电、A/B 线和设备 ID。")
        if len(frame) != expected + 8 or frame[:7] != prefix or sum(frame[2:-1]) & 0xff != frame[-1]:
            raise OSError("RS485 应答校验失败。请核对波特率、协议和接线。")
        return frame[7:-1]

    def read(self, address, count):
        data = self.exchange(0x11, address, bytes((count * 2,)), count * 2)
        return list(struct.unpack(f"<{count}h", data))

    def write(self, address, values):
        data = struct.pack(f"<{len(values)}h", *values)
        if self.exchange(0x12, address, data, 1) != b"\x01":
            raise OSError(f"灵巧手拒绝写入寄存器 {address}。")

    def close(self):
        self.serial.close()


class SimulatedHand:
    def __init__(self):
        self.angles = list(OPEN)
        self.stop = 0

    def read(self, address, count):
        if address == ANGLE_ACT:
            return self.angles[:count]
        return [self.stop]

    def write(self, address, values):
        if address == ANGLE_SET and not self.stop:
            self.angles = [old if new == -1 else new for old, new in zip(self.angles, values)]

    def close(self):
        pass


class Hand:
    def __init__(self, simulate):
        self.simulate = simulate
        self.lock = Lock()
        self.link = None
        self.port = None
        self.actual = None
        self.sent = None
        self.token = None
        self.position_requested = False
        self.deadline = 0
        self.last_sent = 0
        self.side = False
        self.reason = ""
        Thread(target=self.watch, daemon=True).start()

    def status(self):
        return dict(connected=self.link is not None, armed=self.token is not None,
                    port=self.port, actual=self.actual, sent=self.sent,
                    simulated=self.simulate, reason=self.reason)

    def connect(self, data):
        port, device_id, baudrate = data.get("port"), data.get("id"), data.get("baud")
        if not isinstance(port, str) or not re.fullmatch(r"COM[1-9]\d{0,3}", port, re.I):
            raise ValueError("请选择 Windows COM 串口。")
        if type(device_id) is not int or not 1 <= device_id <= 254:
            raise ValueError("设备 ID 必须为 1–254。")
        if baudrate not in (115200, 57600, 19200, 921600):
            raise ValueError("波特率不在 RH56F1 支持列表中。")
        if self.link:
            raise ValueError("请先断开当前串口。")
        try:
            link = SimulatedHand() if self.simulate else InspireSerial(port, device_id, baudrate)
        except serial.SerialException as exc:
            raise OSError(f"无法打开 {port}。请关闭因时上位机或其他占用该串口的程序。") from exc
        try:
            actual = link.read(ANGLE_ACT, 6)
            if not all(0 < angle < 2200 for angle in actual):
                raise OSError("角度回读不在 RH56F1 的合理范围内。请核对设备型号。")
        except Exception:
            link.close()
            raise
        self.link, self.port, self.actual = link, port.upper(), actual
        self.reason, self.sent = "", None

    def authorize(self, data):
        token = data.get("token")
        if self.token is None or not isinstance(token, str) or not compare_digest(token, self.token):
            raise ValueError("跟随未启用或已停止。")

    def arm(self, data):
        if not self.link or self.token:
            raise ValueError("请检查串口连接和跟随状态。")
        self.side = data.get("side") is True
        count = 6 if self.side else 5
        if self.link.read(EMERGENCY_STOP, 1)[0]:
            raise ValueError("设备处于急停状态，请在原厂上位机确认并解除后重新连接。")
        self.actual = self.link.read(ANGLE_ACT, 6)
        if not all(0 < angle < 2200 for angle in self.actual):
            raise OSError("角度回读异常，无法启用。")
        self.link.write(MODE, [0] * count)
        self.link.write(FORCE, [220] * count)
        self.link.write(SPEED, [MOTION_SPEED] * count)
        self.position_requested = False
        self.sent = list(self.actual)
        self.last_sent = 0
        self.deadline = monotonic() + 1.0
        self.reason = ""
        self.token = token_hex(24)
        return self.token

    def move(self, data):
        self.authorize(data)
        values = data.get("pose")
        if not isinstance(values, list) or len(values) != 6 or any(
            type(v) not in (int, float) or not 0 <= v <= 1 for v in values
        ):
            raise ValueError("跟随需要 6 个在 0–1 内的关节输入。")
        now = monotonic()
        elapsed = now - self.last_sent if self.last_sent else 0.05
        if elapsed < COMMAND_INTERVAL:
            return
        step = round(SLEW_RATE * min(elapsed, 0.075))
        self.last_sent = now
        self.actual = self.link.read(ANGLE_ACT, 6)
        if not all(0 < angle < 2200 for angle in self.actual):
            raise OSError("角度回读异常，跟随已停止。")
        targets = []
        for i, (ratio, opened, closed, (low, high)) in enumerate(zip(values, OPEN, CLOSED, LIMITS)):
            if i == 5 and not self.side:
                targets.append(-1)
                continue
            previous = max(low, min(high, self.sent[i]))
            actual = max(low, min(high, self.actual[i]))
            desired = round(opened + (closed - opened) * ratio)
            if desired > previous:
                target = min(desired, previous + step, actual + MAX_LEAD[i])
                changed = target - previous >= DEADBAND[i]
            else:
                target = max(desired, previous - step, actual - MAX_LEAD[i])
                changed = previous - target >= DEADBAND[i]
            targets.append(target if changed else -1)
        if any(target != -1 for target in targets):
            # Preserve other fingers' setpoints while one finger is changing.
            # Only the disabled thumb channel uses the firmware's ignore value.
            for i, (low, high) in enumerate(LIMITS):
                if targets[i] == -1 and (i != 5 or self.side):
                    targets[i] = max(low, min(high, self.sent[i]))
            self.position_requested = True
            self.link.write(ANGLE_SET, targets)
            self.sent = [previous if target == -1 else target for target, previous in zip(targets, self.sent)]
        self.deadline = monotonic() + TIMEOUT

    def stop(self, reason):
        requested = self.token is not None and self.position_requested
        self.token = None
        self.position_requested = False
        self.reason = reason
        if not requested:
            return

        try:
            if self.link.read(EMERGENCY_STOP, 1)[0]:
                return
            self.actual = self.link.read(ANGLE_ACT, 6)
            count = 6 if self.side else 5
            # An angle outside the writable range must not jump to the nearest limit.
            hold = [value if low <= value <= high and i < count else -1
                    for i, (value, (low, high)) in enumerate(zip(self.actual, LIMITS))]
            if any(value != -1 for value in hold):
                self.link.write(ANGLE_SET, hold)
                self.sent = [value if value != -1 else previous
                             for value, previous in zip(hold, self.sent)]
            if -1 in hold[:count]:
                self.reason += "。未收到全部通道的当前位置保持确认。"
        except OSError:
            self.reason += "。未收到当前位置保持确认，请检查设备和串口。"

    def disconnect(self):
        if self.token:
            self.stop("已停止跟随")
        if self.link:
            self.link.close()
        self.link, self.port, self.actual, self.sent = None, None, None, None

    def watch(self):
        while True:
            sleep(0.05)
            with self.lock:
                if self.token and monotonic() > self.deadline:
                    self.stop("跟踪数据超时，已结束跟随")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB), **kwargs)

    def serve(self, payload, status=200):
        data = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def host_ok(self):
        return self.headers.get("Host") in self.server.allowed_hosts

    def do_GET(self):
        if not self.host_ok():
            self.serve({"error": "请使用本机网页地址。"}, 403)
            return
        path = urlsplit(self.path).path
        if path == "/api/status":
            with self.server.hand.lock:
                self.serve(self.server.hand.status())
        elif path == "/api/ports":
            ports = [{"name": p.device, "description": p.description, "ftdi": p.vid == 0x0403}
                     for p in list_ports.comports()]
            self.serve({"ports": ports, "limits": [OPEN, CLOSED]})
        else:
            super().do_GET()

    def do_POST(self):
        if not self.host_ok() or self.headers.get("Origin") != f"http://{self.headers.get('Host')}":
            self.serve({"error": "请从本机应用操作。"}, 403)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 1 <= size <= 2048:
                raise ValueError()
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError()
        except ValueError:
            self.serve({"error": "请求数据无效。"}, 400)
            return
        hand = self.server.hand
        with hand.lock:
            try:
                reply = {}
                if self.path == "/api/connect":
                    hand.connect(data)
                elif self.path == "/api/disconnect":
                    hand.disconnect()
                elif self.path == "/api/arm":
                    reply["token"] = hand.arm(data)
                elif self.path == "/api/move":
                    hand.move(data)
                elif self.path == "/api/stop":
                    hand.authorize(data)
                    hand.stop("已停止跟随")
                else:
                    self.serve({"error": "接口不存在。"}, 404)
                    return
                self.serve({**hand.status(), **reply})
            except ValueError as exc:
                self.serve({**hand.status(), "error": str(exc)}, 409)
            except OSError as exc:
                if hand.token:
                    hand.stop("串口通信中断，已结束跟随")
                self.serve({**hand.status(), "error": str(exc)}, 502)

    def log_message(self, *args):
        pass


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--http-port", type=int, default=8765)
    args.add_argument("--simulate", action="store_true")
    args.add_argument("--open", action="store_true")
    options = args.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", options.http_port), Handler) as http:
        port = http.server_port
        http.allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        http.hand = Hand(options.simulate)
        url = f"http://127.0.0.1:{port}"
        print(f"手部视觉跟随  {url}" + ("  [模拟]" if options.simulate else ""), flush=True)
        if options.open:
            webbrowser.open(url)
        try:
            http.serve_forever()
        except KeyboardInterrupt:
            with http.hand.lock:
                http.hand.disconnect()


if __name__ == "__main__":
    main()
