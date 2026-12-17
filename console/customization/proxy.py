"""Proxy the local customization service behind Console's host and request checks."""

import http.client
import os
import select
import socket


class _CustomizationConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(os.environ["HG_CUSTOMIZATION_SOCKET"])


def dispatch(handler, path: str, query: str = ""):
    if not os.environ.get("HG_CUSTOMIZATION_SOCKET"):
        return handler._send({"message": "请启动定制服务"}, 503)
    if not path.startswith("/api/customization/") or "%" in path:
        return handler._send({"message": "定制请求路径无效"}, 400)
    connection = _CustomizationConnection("localhost")
    sent = False
    try:
        data = None
        headers = {}
        if handler.command == "POST":
            data = handler.rfile.read(int(handler.headers["Content-Length"]))
            headers["Content-Type"] = "application/json"
        target = f"{path}?{query}" if query else path
        connection.request(handler.command, target, body=data, headers=headers)
        if handler.command == "POST" and path.endswith("/regrade"):
            # A rescore belongs to the requesting client. Close the local
            # socket on a browser disconnect so the grader can stop promptly.
            waiter = select.poll()
            waiter.register(connection.sock, select.POLLIN)
            waiter.register(handler.connection, select.POLLRDHUP)
            if any(fd == handler.connection.fileno() for fd, _ in waiter.poll()):
                return
        with connection.getresponse() as response:
            kind = response.getheader("Content-Type", "application/json")
            if kind.startswith(("application/octet-stream", "application/zip")):
                handler.send_response(response.status)
                handler.send_header("Content-Type", kind)
                handler.send_header("X-Content-Type-Options", "nosniff")
                if disposition := response.getheader("Content-Disposition"):
                    handler.send_header("Content-Disposition", disposition)
                handler.send_header("Cache-Control", "no-store")
                handler.send_header("Connection", "close")
                handler.close_connection = True
                handler.end_headers()
                sent = True
                while chunk := response.read1():
                    handler.wfile.write(chunk)
                return
            if not kind.startswith("text/event-stream"):
                return handler._send(response.read(), response.status, ctype=kind,
                                     disposition=response.getheader("Content-Disposition"))
            handler.send_response(response.status)
            handler.send_header("Content-Type", kind)
            handler.send_header("Cache-Control", "no-store")
            handler.send_header("Connection", "close")
            handler.close_connection = True
            handler.end_headers()
            sent = True
            while chunk := response.read1():
                handler.wfile.write(chunk)
                handler.wfile.flush()
    except (OSError, http.client.HTTPException):
        if not sent:
            return handler._send({"message": "暂时无法连接定制服务"}, 503)
    finally:
        connection.close()
