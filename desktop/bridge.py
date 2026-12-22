"""Outbound desktop relay. No shell strings, model keys, or public listener."""
import base64
import json
import os
import subprocess
import sys
import threading
import time
import http.client
import urllib.parse
import select
import socket

CONFIG = {}
BASE = ''
STOP = threading.Event()
CAPTURE = threading.Lock()
SEEN = {}  # A delivered action is never executed twice, even if its ack is lost.
LOCAL = threading.local()
URL = None
LAST_ERROR = 'none'

class VncCleanupError(Exception):
    pass

def request(path, data=None, binary=False):
    global LAST_ERROR
    payload = data if binary else (json.dumps(data).encode() if data is not None else None)
    headers={
        'Authorization': 'Bearer ' + CONFIG['token'],
        'Content-Type': 'image/jpeg' if binary else 'application/json',
        'ngrok-skip-browser-warning': '1',
    }
    try:
        if not getattr(LOCAL, 'connection', None):
            LOCAL.connection = http.client.HTTPSConnection(URL.hostname, URL.port or 443, timeout=15)
        LOCAL.connection.request('POST' if payload is not None else 'GET', URL.path + path, body=payload, headers=headers)
        res = LOCAL.connection.getresponse()
        result = res.read()
        if res.status in (401, 404, 410):
            print('COMPUTER_LAB_RELAY_ENDED', res.status, flush=True)
            STOP.set()
        if res.status != 200:
            raise RuntimeError('Relay HTTP ' + str(res.status))
        return json.loads(result)
    except Exception as error:
        LAST_ERROR = type(error).__name__
        if getattr(LOCAL, 'connection', None):
            LOCAL.connection.close()
            LOCAL.connection = None
        raise

def run(*args, **kwargs):
    return subprocess.run(args, check=True, timeout=5, capture_output=True, **kwargs)

def screenshot():
    with CAPTURE:
        run('scrot', '-o', '/tmp/computer-lab-screen.png')
        return run('convert', '/tmp/computer-lab-screen.png', '-quality', '72', 'jpeg:-').stdout

def execute(action):
    kind = action['action']
    coord = action.get('coordinate')
    if coord:
        if len(coord) != 2 or not all(isinstance(n, int) for n in coord) or not (0 <= coord[0] < 1280 and 0 <= coord[1] < 800):
            raise ValueError('Invalid coordinate')
    if kind == 'screenshot':
        return {'jpeg': base64.b64encode(screenshot()).decode()}
    if kind == 'cursor_position':
        return {'text': run('xdotool', 'getmouselocation', '--shell').stdout.decode()}
    if kind == 'wait':
        time.sleep(min(3, max(.1, float(action.get('duration', 1)))))
    elif kind == 'type':
        # Clipboard handles Unicode without shell expansion or key-name interpretation.
        text = action['text']
        if len(text) > 8000 or '\0' in text:
            raise ValueError('Invalid text')
        process = subprocess.Popen(['xclip', '-selection', 'clipboard', '-in'], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        process.communicate(text.encode(), timeout=3)
        run('xdotool', 'key', '--clearmodifiers', 'ctrl+v')
    elif kind == 'key':
        text = action['text'].replace('CTRL', 'ctrl').replace('SUPER', 'super').replace('ALT', 'alt')
        if len(text) > 100 or not all(c.isalnum() or c in '_+ ' for c in text):
            raise ValueError('Invalid key')
        run('xdotool', 'key', '--clearmodifiers', *text.split())
    elif kind == 'left_click_drag':
        run('xdotool', 'mousedown', '1')
        try:
            run('xdotool', 'mousemove', str(coord[0]), str(coord[1]))
        finally:
            run('xdotool', 'mouseup', '1')
    elif kind in ('left_click','right_click','middle_click','double_click','triple_click','mouse_move','scroll'):
        if coord:
            run('xdotool','mousemove',str(coord[0]),str(coord[1]))
        if kind == 'scroll':
            button = {'up':4,'down':5,'left':6,'right':7}[action['scroll_direction']]
            count = int(action['scroll_amount'])
            if not 1 <= count <= 10:
                raise ValueError('Invalid scroll count')
            run('xdotool','click','--repeat',str(count),'--delay','60',str(button))
        elif kind != 'mouse_move':
            button = {'right_click':'3','middle_click':'2'}.get(kind,'1')
            count = {'double_click':'2','triple_click':'3'}.get(kind,'1')
            run('xdotool','click','--repeat',count,'--delay','100',button)
    else:
        raise ValueError('Unsupported action')
    return {'text':'OK'}

def frames():
    while not STOP.is_set():
        try:
            request('/frame', screenshot(), binary=True)
        except Exception as error:
            print('COMPUTER_LAB_FRAME_RETRY', type(error).__name__, flush=True)
            STOP.wait(1)
        STOP.wait(.35)

def vnc_connection(ws):
    """Wait for admission, then carry RFB bytes without interpreting desktop input."""
    import websocket
    tcp = None
    try:
        while not STOP.is_set() and time.time() * 1000 < CONFIG['expiresAt']:
            # TLS can have decrypted bytes pending even when select() says the
            # underlying socket is idle. Do not strand a key-up in that buffer.
            buffered = getattr(ws.sock, 'pending', lambda: 0)() > 0
            readable, _, _ = select.select([ws.sock] + ([tcp] if tcp else []), [], [], 0 if buffered else 1)
            if buffered and ws.sock not in readable:
                readable.append(ws.sock)
            if ws.sock in readable:
                opcode, data = ws.recv_data(control_frame=True)
                if opcode == websocket.ABNF.OPCODE_CLOSE:
                    return
                if opcode in (websocket.ABNF.OPCODE_PING, websocket.ABNF.OPCODE_PONG):
                    continue
                if tcp is None:
                    if opcode != websocket.ABNF.OPCODE_TEXT or json.loads(data) != {'connect': True}:
                        raise ValueError('Invalid desktop admission')
                    tcp = socket.create_connection(('127.0.0.1', 5900), timeout=5)
                elif opcode == websocket.ABNF.OPCODE_BINARY:
                    tcp.sendall(data)
                else:
                    raise ValueError('Invalid desktop stream')
            if tcp and tcp in readable:
                data = tcp.recv(65536)
                if not data:
                    return
                ws.send_binary(data)
    finally:
        if tcp:
            tcp.close()
            try:
                # Synchronous library commands fence queued input and release
                # held keys before advertising another connection to the relay.
                run('x11vnc', '-display', os.environ.get('DISPLAY', ':99'), '-sync', '-R', 'disconnect:all')
                run('x11vnc', '-display', os.environ.get('DISPLAY', ':99'), '-sync', '-R', 'clear_keys')
                run('xdotool', 'mouseup', '1', 'mouseup', '2', 'mouseup', '3')
            except Exception as error:
                raise VncCleanupError('Desktop input cleanup was not confirmed') from error


def vnc():
    import websocket
    url = urllib.parse.urlunsplit(('wss', URL.netloc, URL.path + '/vnc', '', ''))
    while not STOP.is_set() and time.time() * 1000 < CONFIG['expiresAt']:
        ws = None
        try:
            ws = websocket.create_connection(url, timeout=10, subprotocols=['binary'],
                header={'Authorization': 'Bearer ' + CONFIG['token'], 'ngrok-skip-browser-warning': '1'})
            vnc_connection(ws)
        except VncCleanupError:
            # Keep the session fenced instead of admitting a new controller.
            print('COMPUTER_LAB_VNC_DISCONNECTED VncCleanupError', flush=True)
            return
        except websocket.WebSocketBadStatusException as error:
            if error.status_code in (401, 403, 404, 410):
                STOP.set()
            print('COMPUTER_LAB_VNC_DISCONNECTED', type(error).__name__, flush=True)
        except Exception as error:
            print('COMPUTER_LAB_VNC_DISCONNECTED', type(error).__name__, flush=True)
        finally:
            if ws:
                ws.close()
        # Re-advertise availability with a NEW connection, never replay input.
        STOP.wait(1)


def main():
    global CONFIG, BASE, URL
    CONFIG = json.load(open(os.path.expanduser('~/.computer-lab.json')))
    BASE = CONFIG['url'].rstrip('/') + '/bridge/' + CONFIG['sessionId']
    URL = urllib.parse.urlsplit(BASE)
    threading.Thread(target=vnc, daemon=True).start()
    threading.Thread(target=frames, daemon=True).start()
    last_contact = time.monotonic()
    while not STOP.is_set() and time.time() * 1000 < CONFIG['expiresAt']:
        try:
            command = request('/commands').get('command')
            last_contact = time.monotonic()
            if command:
                cid = command['id']
                if cid not in SEEN:
                    try:
                        SEEN[cid] = execute(command['action'])
                    except Exception as error:
                        SEEN[cid] = {'error': type(error).__name__ + ': desktop action failed'}
                    if len(SEEN) > 256:
                        del SEEN[next(iter(SEEN))]
                try:
                    request('/ack', {'id':cid,'result':SEEN[cid]})
                except Exception:
                    # Do not replay a mouse/keyboard action after an uncertain acknowledgement.
                    pass
            else:
                STOP.wait(.15)
        except Exception as error:
            print('COMPUTER_LAB_COMMAND_RETRY', type(error).__name__, flush=True)
            if time.monotonic() - last_contact > 60:
                print('COMPUTER_LAB_CONTACT_LOST', LAST_ERROR, flush=True)
                STOP.set()
                sys.exit(1)
            STOP.wait(1)
    STOP.set()


if __name__ == '__main__':
    main()
