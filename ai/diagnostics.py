import base64
import ipaddress
import os
import re
import socket
import subprocess
import time
from urllib.parse import urlparse

import cv2

from config import mask_rtsp_url, mask_secrets


def get_local_ipv4_networks():
    """Inspect local OS interfaces without modifying any network settings."""
    interfaces = []
    try:
        out = subprocess.check_output(['ifconfig'], text=True, stderr=subprocess.DEVNULL, timeout=2)
        current_iface = None
        for line in out.splitlines():
            m_if = re.match(r'^([a-zA-Z0-9_.-]+):', line)
            if m_if:
                current_iface = m_if.group(1)
                continue
            m_inet = re.search(r'inet\s+(\d+\.\d+\.\d+\.\d+)\s+netmask\s+0x([0-9a-fA-F]+)', line)
            if m_inet and current_iface:
                ip = m_inet.group(1)
                if ip == '127.0.0.1':
                    continue
                mask_int = int(m_inet.group(2), 16)
                prefix = bin(mask_int).count('1')
                try:
                    net = ipaddress.IPv4Network(f'{ip}/{prefix}', strict=False)
                    interfaces.append({
                        'interface': current_iface,
                        'ip': ip,
                        'cidr': str(net),
                    })
                except Exception:
                    interfaces.append({'interface': current_iface, 'ip': ip, 'cidr': None})
    except Exception:
        try:
            hostname = socket.gethostname()
            ip = socket.gethostbyname(hostname)
            if ip and not ip.startswith('127.'):
                interfaces.append({'interface': 'default', 'ip': ip, 'cidr': None})
        except Exception:
            pass
    return interfaces


def validate_rtsp_url(rtsp_url: str):
    if not rtsp_url or not isinstance(rtsp_url, str):
        return {'valid': False, 'error_code': 'invalid_rtsp_url', 'message': 'RTSP URL is empty'}
    trimmed = rtsp_url.strip()
    if not trimmed.lower().startswith('rtsp://'):
        return {'valid': False, 'error_code': 'invalid_rtsp_url', 'message': 'URL must start with rtsp://'}
    try:
        parsed = urlparse(trimmed)
    except Exception:
        return {'valid': False, 'error_code': 'invalid_rtsp_url', 'message': 'Malformed RTSP URL'}

    host = parsed.hostname
    if not host:
        return {'valid': False, 'error_code': 'invalid_rtsp_url', 'message': 'Camera IP/hostname missing'}
    port = parsed.port or 554
    username = parsed.username or ''
    password = parsed.password or ''
    placeholder = (
        bool(username or password)
        and (
            username.upper() in ('USERNAME', 'USER')
            or password.upper() in ('PASSWORD', 'PASS')
        )
    )
    return {
        'valid': True,
        'host': host,
        'port': port,
        'path': parsed.path or '/',
        'has_credentials': bool(username and password and not placeholder),
        'placeholder_credentials': placeholder,
        'username': username,
        'password': password,
        'masked_url': mask_rtsp_url(trimmed),
    }


def probe_rtsp_handshake(host: str, port: int, path: str, username: str, password: str, timeout_s: float = 2.5):
    """Send RTSP OPTIONS/DESCRIBE over raw TCP to classify auth, transport, and SDP codec."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout_s)
    t0 = time.time()
    try:
        sock.connect((host, port))
    except socket.timeout:
        sock.close()
        return {'tcp_ok': False, 'status_code': 'timeout', 'latency_ms': round((time.time() - t0) * 1000, 1),
                'detail': f'TCP connection to {host}:{port} timed out (camera offline, VLAN isolated, or firewall blocked).'}
    except ConnectionRefusedError:
        sock.close()
        return {'tcp_ok': False, 'status_code': 'connection_refused', 'latency_ms': round((time.time() - t0) * 1000, 1),
                'detail': f'Connection refused by {host}:{port} (RTSP service disabled or wrong port).'}
    except socket.gaierror as e:
        sock.close()
        return {'tcp_ok': False, 'status_code': 'dns_error', 'latency_ms': round((time.time() - t0) * 1000, 1),
                'detail': f'Cannot resolve host {host}: {e}'}
    except OSError as e:
        sock.close()
        return {'tcp_ok': False, 'status_code': 'unreachable', 'latency_ms': round((time.time() - t0) * 1000, 1),
                'detail': f'Network unreachable for {host}:{port}: {mask_secrets(str(e))}'}

    tcp_latency = round((time.time() - t0) * 1000, 1)

    try:
        uri = f'rtsp://{host}:{port}{path}'
        auth_header = ''
        if username and password:
            token = base64.b64encode(f'{username}:{password}'.encode('utf-8')).decode('ascii')
            auth_header = f'Authorization: Basic {token}\r\n'
        req = (
            f'DESCRIBE {uri} RTSP/1.0\r\n'
            f'CSeq: 1\r\n'
            f'Accept: application/sdp\r\n'
            f'User-Agent: VideoAttend-Diagnostics/1.0\r\n'
            f'{auth_header}\r\n'
        )
        sock.sendall(req.encode('utf-8'))
        resp = b''
        sock.settimeout(2.0)
        while len(resp) < 8192:
            try:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                resp += chunk
                if b'\r\n\r\n' in resp and (b'm=video' in resp or b'401' in resp or b'404' in resp):
                    break
            except socket.timeout:
                break
        sock.close()
        text = resp.decode('utf-8', errors='replace')
        first_line = text.splitlines()[0] if text.splitlines() else ''
        codecs = re.findall(r'a=rtpmap:\d+\s+([A-Za-z0-9_-]+)/', text)
        if '401' in first_line:
            return {
                'tcp_ok': True,
                'rtsp_ok': False,
                'status_code': 'auth_failed',
                'latency_ms': tcp_latency,
                'rtsp_response': first_line,
                'codecs': codecs,
                'detail': 'RTSP authentication failed (401 Unauthorized). Check camera username/password.',
            }
        if '404' in first_line:
            return {
                'tcp_ok': True,
                'rtsp_ok': False,
                'status_code': 'stream_not_found',
                'latency_ms': tcp_latency,
                'rtsp_response': first_line,
                'codecs': codecs,
                'detail': f'RTSP stream path "{path}" not found (404). Verify stream1/stream2 path.',
            }
        if '200' in first_line:
            return {
                'tcp_ok': True,
                'rtsp_ok': True,
                'status_code': 'rtsp_ok',
                'latency_ms': tcp_latency,
                'rtsp_response': first_line,
                'codecs': codecs,
                'detail': f'RTSP DESCRIBE succeeded ({first_line}). Codecs: {", ".join(codecs) if codecs else "unknown"}',
            }
        if not first_line:
            return {
                'tcp_ok': True,
                'rtsp_ok': False,
                'status_code': 'rtsp_transport_error',
                'latency_ms': tcp_latency,
                'rtsp_response': '',
                'codecs': [],
                'detail': 'TCP port 554 accepted connection, but no RTSP response received.',
            }
        return {
            'tcp_ok': True,
            'rtsp_ok': False,
            'status_code': 'rtsp_transport_error',
            'latency_ms': tcp_latency,
            'rtsp_response': first_line,
            'codecs': codecs,
            'detail': f'Unexpected RTSP response: {first_line}',
        }
    except Exception as e:
        try:
            sock.close()
        except Exception:
            pass
        return {
            'tcp_ok': True,
            'rtsp_ok': False,
            'status_code': 'rtsp_transport_error',
            'latency_ms': tcp_latency,
            'detail': f'RTSP handshake error: {mask_secrets(str(e))}',
        }


def run_camera_diagnostics(role: str, rtsp_url: str, camera_subnet_cidr: str = '172.33.15.0/24', camera_gateway: str = '172.33.13.1'):
    """Run non-destructive network, TCP 554, RTSP, and decoder diagnostics."""
    parsed = validate_rtsp_url(rtsp_url)
    local_nets = get_local_ipv4_networks()

    report = {
        'role': role,
        'checked_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'masked_url': parsed.get('masked_url', mask_rtsp_url(rtsp_url)),
        'url_valid': parsed['valid'],
        'has_credentials': parsed.get('has_credentials', False),
        'placeholder_credentials': parsed.get('placeholder_credentials', True),
        'local_interfaces': local_nets,
        'configured_subnet': camera_subnet_cidr,
        'configured_gateway': camera_gateway,
        'subnet_analysis': {},
        'tcp_check': {},
        'rtsp_check': {},
        'decoder_check': {},
        'overall_status': 'error',
        'diagnosis_code': '',
        'recommendations': [],
    }

    if not parsed['valid']:
        report['diagnosis_code'] = parsed['error_code']
        report['recommendations'].append(parsed['message'])
        return report

    host = parsed['host']
    port = parsed['port']

    # Analyze subnet match against local interfaces and configured gateway
    same_subnet = False
    try:
        cam_ip = ipaddress.IPv4Address(host)
        for iface in local_nets:
            if iface.get('cidr') and cam_ip in ipaddress.IPv4Network(iface['cidr'], strict=False):
                same_subnet = True
                break
        subnet_net = ipaddress.IPv4Network(camera_subnet_cidr, strict=False)
        gw_in_subnet = False
        try:
            gw_ip = ipaddress.IPv4Address(camera_gateway)
            gw_in_subnet = gw_ip in subnet_net
        except Exception:
            gw_ip = None

        report['subnet_analysis'] = {
            'camera_ip': host,
            'local_same_subnet': same_subnet,
            'expected_camera_subnet': camera_subnet_cidr,
            'gateway_in_camera_subnet': gw_in_subnet,
            'note': (
                'Host is in the same local subnet as camera.'
                if same_subnet
                else f'Deployment computer is not in {camera_subnet_cidr}. Communication requires campus L3 routing/VLAN access. Note: configured gateway {camera_gateway} is outside {camera_subnet_cidr}, which may explain camera gateway validation warnings if cross-VLAN routing is needed.'
            ),
        }
    except Exception:
        report['subnet_analysis'] = {'camera_ip': host, 'local_same_subnet': False}

    if parsed['placeholder_credentials']:
        report['recommendations'].append(
            'Camera RTSP URL still uses placeholder USERNAME/PASSWORD. Configure valid credentials in Settings or .env before connecting.'
        )

    probe = probe_rtsp_handshake(host, port, parsed['path'], parsed['username'], parsed['password'])
    report['tcp_check'] = {
        'reachable': probe.get('tcp_ok', False),
        'port': port,
        'latency_ms': probe.get('latency_ms'),
        'status_code': probe.get('status_code'),
        'detail': probe.get('detail'),
    }

    if not probe.get('tcp_ok'):
        report['overall_status'] = 'unreachable'
        report['diagnosis_code'] = probe.get('status_code', 'unreachable')
        if not same_subnet:
            report['recommendations'].append(
                f'Connect this machine to the campus VLAN/subnet ({camera_subnet_cidr}) or ensure routing/firewall permits TCP port {port} to {host}.'
            )
        report['recommendations'].append(probe.get('detail', 'Verify camera power, Ethernet link, and IP address.'))
        return report

    report['rtsp_check'] = {
        'ok': probe.get('rtsp_ok', False),
        'status_code': probe.get('status_code'),
        'response': probe.get('rtsp_response', ''),
        'codecs': probe.get('codecs', []),
        'detail': probe.get('detail'),
    }

    if not probe.get('rtsp_ok'):
        report['overall_status'] = 'rtsp_error'
        report['diagnosis_code'] = probe.get('status_code', 'rtsp_transport_error')
        report['recommendations'].append(probe.get('detail', 'Verify RTSP stream path and credentials.'))
        return report

    # Brief OpenCV FFmpeg decode test (only when TCP + RTSP DESCRIBE succeeded)
    os.environ['OPENCV_FFMPEG_CAPTURE_OPTIONS'] = 'rtsp_transport;tcp|stimeout;3000000'
    t0 = time.time()
    cap = cv2.VideoCapture(rtsp_url, cv2.CAP_FFMPEG)
    if not cap.isOpened():
        report['decoder_check'] = {
            'ok': False,
            'status_code': 'decoder_error',
            'detail': 'RTSP DESCRIBE succeeded, but FFmpeg/OpenCV VideoCapture failed to open stream (check codec H.264/H.265 or auth digest).',
        }
        report['overall_status'] = 'decoder_error'
        report['diagnosis_code'] = 'decoder_error'
        return report

    ok, frame = cap.read()
    decode_ms = round((time.time() - t0) * 1000, 1)
    cap.release()
    if not ok or frame is None or frame.size == 0:
        report['decoder_check'] = {
            'ok': False,
            'status_code': 'stream_timeout',
            'latency_ms': decode_ms,
            'detail': 'Stream opened, but no valid video frame was decoded within timeout.',
        }
        report['overall_status'] = 'decoder_error'
        report['diagnosis_code'] = 'stream_timeout'
        return report

    h, w = frame.shape[:2]
    report['decoder_check'] = {
        'ok': True,
        'status_code': 'ok',
        'latency_ms': decode_ms,
        'resolution': f'{w}x{h}',
        'detail': f'Decoded video frame successfully ({w}x{h}) in {decode_ms} ms.',
    }
    report['overall_status'] = 'healthy'
    report['diagnosis_code'] = 'ok'
    return report
