import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import sys
import time
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('bridge', Path(__file__).parent.parent / 'desktop/bridge.py')
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
ABNF = SimpleNamespace(OPCODE_TEXT=1, OPCODE_BINARY=2, OPCODE_CLOSE=8, OPCODE_PING=9, OPCODE_PONG=10)


class BridgeTest(unittest.TestCase):
    def setUp(self):
        bridge.STOP.clear()
        bridge.CONFIG = {'expiresAt': (time.time() + 60) * 1000}

    def test_repeated_clicks_scroll_and_drag_do_not_wait_for_pointer_motion(self):
        # Older xdotool --sync can block at an already-reached coordinate.
        commands = []
        def run(*args):
            if '--sync' in args:
                raise TimeoutError('same-position mouse move')
            commands.append(args)
        with patch.object(bridge, 'run', run):
            for action in ['left_click', 'left_click', 'mouse_move', 'scroll', 'left_click_drag']:
                bridge.execute({'action': action, 'coordinate': [100, 100], 'scroll_direction': 'down', 'scroll_amount': 3})
        self.assertEqual(sum(c[1] == 'click' for c in commands), 3)
        self.assertIn(('xdotool', 'mouseup', '1'), commands)

    def test_tunnel_waits_for_admission_streams_once_and_cleans_up(self):
        tcp = Mock()
        ws = Mock()
        ws.sock.pending.return_value = 0
        ws.recv_data.side_effect = [(1, b'{"connect":true}'), (2, b'key-down'), (2, b'key-up'), (8, b'')]
        with patch.dict(sys.modules, {'websocket': SimpleNamespace(ABNF=ABNF)}), \
             patch.object(bridge.select, 'select', return_value=([ws.sock], [], [])), \
             patch.object(bridge.socket, 'create_connection', return_value=tcp) as connect, \
             patch.object(bridge, 'run') as run:
            bridge.vnc_connection(ws)
        connect.assert_called_once_with(('127.0.0.1', 5900), timeout=5)
        self.assertEqual([c.args[0] for c in tcp.sendall.call_args_list], [b'key-down', b'key-up'])
        tcp.close.assert_called_once()
        self.assertEqual([c.args[-1] for c in run.call_args_list], ['disconnect:all', 'clear_keys', '3'])

    def test_tls_buffered_keyup_does_not_wait_for_a_new_network_packet(self):
        tcp, ws = Mock(), Mock()
        ws.sock.pending.return_value = 12
        ws.recv_data.side_effect = [(1, b'{"connect":true}'), (2, b'key-up'), (8, b'')]
        with patch.dict(sys.modules, {'websocket': SimpleNamespace(ABNF=ABNF)}), \
             patch.object(bridge.select, 'select', return_value=([], [], [])), \
             patch.object(bridge.socket, 'create_connection', return_value=tcp), patch.object(bridge, 'run'):
            bridge.vnc_connection(ws)
        tcp.sendall.assert_called_once_with(b'key-up')

    def test_unconfirmed_cleanup_cannot_advertise_a_new_connection(self):
        tcp, ws = Mock(), Mock()
        ws.sock.pending.return_value = 0
        ws.recv_data.side_effect = [(1, b'{"connect":true}'), (8, b'')]
        with patch.dict(sys.modules, {'websocket': SimpleNamespace(ABNF=ABNF)}), \
             patch.object(bridge.select, 'select', return_value=([ws.sock], [], [])), \
             patch.object(bridge.socket, 'create_connection', return_value=tcp), \
             patch.object(bridge, 'run', side_effect=TimeoutError('cleanup')):
            with self.assertRaises(bridge.VncCleanupError):
                bridge.vnc_connection(ws)


if __name__ == '__main__':
    unittest.main()
