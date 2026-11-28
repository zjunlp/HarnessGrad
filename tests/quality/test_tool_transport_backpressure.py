"""Large observations survive a temporarily slow local reader."""
import json
import socket
import time

from eval.service.tool_transport import Relay


def test_large_response_survives_reader_delay(tmp_path):
    expected = 'x' * (1024 * 1024)
    with Relay(tmp_path / 'relay.sock', lambda _op, _args: {'image': expected}) as relay:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
            client.settimeout(10)
            client.connect(str(relay.path))
            client.sendall(b'{"op":"observe","args":{}}\n')
            # Exceed the relay's one-second receive poll while its socket buffer
            # fills. A one-second sendall timeout used to truncate the reply.
            time.sleep(1.4)
            chunks = bytearray()
            while not chunks.endswith(b'\n'):
                block = client.recv(65536)
                assert block
                chunks.extend(block)
            assert json.loads(chunks) == {'ok': True, 'result': {'image': expected}}
        assert relay.receipt['errors'] == 0


def test_relay_shutdown_interrupts_blocked_sender(tmp_path):
    relay = Relay(tmp_path / 'relay.sock', lambda _op, _args: {'image': 'x' * (1024 * 1024)})
    relay.start()
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
            client.connect(str(relay.path))
            client.sendall(b'{"op":"observe","args":{}}\n')
            time.sleep(0.2)
            start = time.monotonic()
            relay.stop()
            assert time.monotonic() - start < 4
            assert not relay._thread.is_alive()
    finally:
        relay.stop()
