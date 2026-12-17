import base64
import hashlib
import ipaddress
import os
import re
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request
import uuid
from urllib.parse import unquote, urlparse

import cv2

from config import mask_rtsp_url, mask_secrets

RECOMMENDED_BASELINE_PROFILE = {
    'codec': 'H.264',
    'resolution': '1920x1080',
    'fps': 15,
    'bitrate': '2-4 Mbps',
    'gop_frames': '15-30',
    'profile': 'Main or Baseline',
    'transport': 'TCP',
}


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
                        'netmask': str(net.netmask),
                        'cidr': str(net),
                    })
                except Exception:
                    interfaces.append({'interface': current_iface, 'ip': ip, 'netmask': None, 'cidr': None})
    except Exception:
        try:
            hostname = socket.gethostname()
            ip = socket.gethostbyname(hostname)
            if ip and not ip.startswith('127.'):
                interfaces.append({'interface': 'default', 'ip': ip, 'netmask': None, 'cidr': None})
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
    try:
        port = parsed.port or 554
    except ValueError:
        return {'valid': False, 'error_code': 'invalid_port', 'message': 'Invalid RTSP port'}
    if port < 1 or port > 65535:
        return {'valid': False, 'error_code': 'invalid_port', 'message': 'RTSP port must be between 1 and 65535'}

    # If host looks like dotted IPv4, validate octets strictly
    if re.match(r'^[\d.]+$', host):
        try:
            ipaddress.IPv4Address(host)
        except Exception:
            return {'valid': False, 'error_code': 'invalid_ip', 'message': f'Invalid IPv4 address: {host}'}

    username = unquote(parsed.username or '')
    password = unquote(parsed.password or '')
    placeholder = (
        bool(username or password)
        and (
            username.upper() in ('USERNAME', 'USER')
            or password.upper() in ('PASSWORD', 'PASS')
        )
    )
    path = parsed.path or '/'
    if parsed.query:
        path = f'{path}?{parsed.query}'

    return {
        'valid': True,
        'host': host,
        'port': port,
        'path': path,
        'has_credentials': bool(username and password and not placeholder),
        'placeholder_credentials': placeholder,
        'username': username,
        'password': password,
        'masked_url': mask_rtsp_url(trimmed),
    }


def check_ffmpeg_capabilities():
    """Inspect OpenCV FFmpeg backend and optional system ffmpeg decoders."""
    build_info = cv2.getBuildInformation()
    opencv_ffmpeg = False
    for line in build_info.splitlines():
        if 'FFMPEG:' in line:
            opencv_ffmpeg = 'YES' in line.upper()
            break

    ffmpeg_bin = shutil.which('ffmpeg')
    cli_decoders = {'h264': None, 'h265': None}
    ffmpeg_version = None

    if ffmpeg_bin:
        try:
            ver_out = subprocess.check_output([ffmpeg_bin, '-version'], text=True, stderr=subprocess.STDOUT, timeout=2)
            ffmpeg_version = ver_out.splitlines()[0] if ver_out else None
        except Exception:
            pass
        try:
            dec_out = subprocess.check_output([ffmpeg_bin, '-decoders'], text=True, stderr=subprocess.DEVNULL, timeout=3)
            cli_decoders['h264'] = bool(re.search(r'\bh264\b', dec_out))
            cli_decoders['h265'] = bool(re.search(r'\bhevc\b|\bh265\b', dec_out))
        except Exception:
            pass

    hw_api_supported = hasattr(cv2, 'CAP_PROP_HW_ACCELERATION') and hasattr(cv2, 'VIDEO_ACCELERATION_ANY')
    return {
        'opencv_version': cv2.__version__,
        'opencv_ffmpeg_available': opencv_ffmpeg,
        'hw_accel_api_present': hw_api_supported,
        'ffmpeg_cli_available': bool(ffmpeg_bin),
        'ffmpeg_cli_path': ffmpeg_bin,
        'ffmpeg_version': ffmpeg_version,
        'h264_decoder_available': cli_decoders['h264'] if ffmpeg_bin else opencv_ffmpeg,
        'h265_decoder_available': cli_decoders['h265'] if ffmpeg_bin else opencv_ffmpeg,
        'note': (
            'System ffmpeg CLI detected.'
            if ffmpeg_bin
            else 'System ffmpeg CLI is not on PATH; decoding uses OpenCV bundled FFmpeg backend (software fallback).'
        ),
    }


def _parse_digest_params(header_val: str):
    params = {}
    for m in re.finditer(r'(\w+)=(?:"([^"]*)"|([^,\s]+))', header_val):
        params[m.group(1).lower()] = m.group(2) if m.group(2) is not None else m.group(3)
    return params


def _build_digest_header(username: str, password: str, method: str, uri: str, challenge_line: str) -> str:
    params = _parse_digest_params(challenge_line)
    realm = params.get('realm', '')
    nonce = params.get('nonce', '')
    qop = params.get('qop', '')
    opaque = params.get('opaque')
    alg = params.get('algorithm', 'MD5').upper()

    ha1 = hashlib.md5(f'{username}:{realm}:{password}'.encode('utf-8')).hexdigest()
    if alg == 'MD5-SESS':
        cnonce = '0a4f113b'
        ha1 = hashlib.md5(f'{ha1}:{nonce}:{cnonce}'.encode('utf-8')).hexdigest()
    ha2 = hashlib.md5(f'{method}:{uri}'.encode('utf-8')).hexdigest()

    if qop:
        qop_val = 'auth' if 'auth' in qop.split(',') else qop.split(',')[0].strip()
        nc = '00000001'
        cnonce = '0a4f113b'
        resp_hash = hashlib.md5(f'{ha1}:{nonce}:{nc}:{cnonce}:{qop_val}:{ha2}'.encode('utf-8')).hexdigest()
        parts = [
            f'username="{username}"',
            f'realm="{realm}"',
            f'nonce="{nonce}"',
            f'uri="{uri}"',
            f'qop={qop_val}',
            f'nc={nc}',
            f'cnonce="{cnonce}"',
            f'response="{resp_hash}"',
        ]
    else:
        resp_hash = hashlib.md5(f'{ha1}:{nonce}:{ha2}'.encode('utf-8')).hexdigest()
        parts = [
            f'username="{username}"',
            f'realm="{realm}"',
            f'nonce="{nonce}"',
            f'uri="{uri}"',
            f'response="{resp_hash}"',
        ]
    if opaque:
        parts.append(f'opaque="{opaque}"')
    return f'Authorization: Digest {", ".join(parts)}\r\n'


def _recv_rtsp_response(sock: socket.socket) -> str:
    resp = b''
    sock.settimeout(2.5)
    while len(resp) < 16384:
        try:
            chunk = sock.recv(4096)
            if not chunk:
                break
            resp += chunk
            if b'\r\n\r\n' in resp:
                text = resp.decode('utf-8', errors='replace')
                m_len = re.search(r'Content-Length:\s*(\d+)', text, re.IGNORECASE)
                if m_len:
                    need = int(m_len.group(1))
                    body = resp.split(b'\r\n\r\n', 1)[1]
                    if len(body) >= need:
                        break
                elif b'm=video' in resp or b'401' in resp or b'404' in resp or b'503' in resp:
                    break
        except socket.timeout:
            break
    return resp.decode('utf-8', errors='replace')


def probe_rtsp_handshake(
    host: str,
    port: int,
    path: str,
    username: str,
    password: str,
    timeout_s: float = 2.5,
    probe_setup_play: bool = False,
    transport: str = 'tcp',
):
    """Send RTSP DESCRIBE (and optional non-intrusive SETUP/TEARDOWN) supporting Basic & Digest auth."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout_s)
    t0 = time.time()
    try:
        sock.connect((host, port))
    except socket.timeout:
        sock.close()
        return {
            'tcp_ok': False, 'rtsp_ok': False, 'status_code': 'timeout',
            'auth_scheme': 'none', 'auth_ok': False,
            'latency_ms': round((time.time() - t0) * 1000, 1),
            'detail': f'TCP connection to {host}:{port} timed out (camera offline, VLAN isolated, or firewall blocked).',
        }
    except ConnectionRefusedError:
        sock.close()
        return {
            'tcp_ok': False, 'rtsp_ok': False, 'status_code': 'connection_refused',
            'auth_scheme': 'none', 'auth_ok': False,
            'latency_ms': round((time.time() - t0) * 1000, 1),
            'detail': f'Connection refused by {host}:{port} (RTSP service disabled or wrong port).',
        }
    except socket.gaierror as e:
        sock.close()
        return {
            'tcp_ok': False, 'rtsp_ok': False, 'status_code': 'dns_error',
            'auth_scheme': 'none', 'auth_ok': False,
            'latency_ms': round((time.time() - t0) * 1000, 1),
            'detail': f'Cannot resolve host {host}: {e}',
        }
    except OSError as e:
        sock.close()
        return {
            'tcp_ok': False, 'rtsp_ok': False, 'status_code': 'network_unreachable',
            'auth_scheme': 'none', 'auth_ok': False,
            'latency_ms': round((time.time() - t0) * 1000, 1),
            'detail': f'Network unreachable for {host}:{port}: {mask_secrets(str(e))}',
        }

    tcp_latency = round((time.time() - t0) * 1000, 1)
    uri = f'rtsp://{host}:{port}{path}'
    auth_scheme = 'none'

    try:
        # Step 1: Send DESCRIBE without Authorization first to detect server auth policy cleanly
        req1 = (
            f'DESCRIBE {uri} RTSP/1.0\r\n'
            f'CSeq: 1\r\n'
            f'Accept: application/sdp\r\n'
            f'User-Agent: VideoAttend-Diagnostics/2.0\r\n\r\n'
        )
        sock.sendall(req1.encode('utf-8'))
        text = _recv_rtsp_response(sock)
        first_line = text.splitlines()[0] if text.splitlines() else ''

        if '401' in first_line:
            challenges = re.findall(r'WWW-Authenticate:\s*(.+)', text, re.IGNORECASE)
            digest_ch = next((c for c in challenges if c.lower().startswith('digest')), None)
            basic_ch = next((c for c in challenges if c.lower().startswith('basic')), None)
            auth_scheme = 'Digest' if digest_ch else ('Basic' if basic_ch else 'Unknown')

            if username and password:
                if digest_ch:
                    auth_hdr = _build_digest_header(username, password, 'DESCRIBE', uri, digest_ch)
                else:
                    token = base64.b64encode(f'{username}:{password}'.encode('utf-8')).decode('ascii')
                    auth_hdr = f'Authorization: Basic {token}\r\n'

                req2 = (
                    f'DESCRIBE {uri} RTSP/1.0\r\n'
                    f'CSeq: 2\r\n'
                    f'Accept: application/sdp\r\n'
                    f'User-Agent: VideoAttend-Diagnostics/2.0\r\n'
                    f'{auth_hdr}\r\n'
                )
                sock.sendall(req2.encode('utf-8'))
                text = _recv_rtsp_response(sock)
                first_line = text.splitlines()[0] if text.splitlines() else ''
        else:
            digest_ch = None
            basic_ch = None

        def _method_auth(method_name: str, target_uri: str) -> str:
            if not (username and password):
                return ''
            if digest_ch:
                return _build_digest_header(username, password, method_name, target_uri, digest_ch)
            if basic_ch:
                token = base64.b64encode(f'{username}:{password}'.encode('utf-8')).decode('ascii')
                return f'Authorization: Basic {token}\r\n'
            return ''

        setup_status = None
        play_status = None
        setup_detail = None

        if '200' in first_line and probe_setup_play:
            # Parse video control track from SDP & test SETUP + TEARDOWN cleanly so camera doesn't retain session
            ctrl_matches = re.findall(r'm=video[\s\S]*?a=control:([^\r\n]+)', text)
            ctrl = ctrl_matches[0].strip() if ctrl_matches else 'trackID=0'
            setup_uri = ctrl if ctrl.startswith('rtsp://') else f'{uri.rstrip("/")}/{ctrl.lstrip("/")}'
            tr_hdr = (
                'RTP/AVP/TCP;unicast;interleaved=0-1'
                if transport == 'tcp'
                else 'RTP/AVP;unicast;client_port=50000-50001'
            )
            setup_req = (
                f'SETUP {setup_uri} RTSP/1.0\r\n'
                f'CSeq: 3\r\n'
                f'Transport: {tr_hdr}\r\n'
                f'User-Agent: VideoAttend-Diagnostics/2.0\r\n'
                f'{_method_auth("SETUP", setup_uri)}\r\n'
            )
            try:
                sock.sendall(setup_req.encode('utf-8'))
                s_resp = _recv_rtsp_response(sock)
                s_line = s_resp.splitlines()[0] if s_resp.splitlines() else ''
                setup_status = s_line
                sess_m = re.search(r'Session:\s*([^\s;\r\n]+)', s_resp, re.IGNORECASE)
                if sess_m:
                    sess_id = sess_m.group(1)
                    if '200' in s_line:
                        play_req = (
                            f'PLAY {uri} RTSP/1.0\r\nCSeq: 4\r\nSession: {sess_id}\r\n'
                            f'Range: npt=0.000-\r\n{_method_auth("PLAY", uri)}\r\n'
                        )
                        sock.sendall(play_req.encode('utf-8'))
                        p_resp = _recv_rtsp_response(sock)
                        play_status = p_resp.splitlines()[0] if p_resp.splitlines() else ''
                    td_req = f'TEARDOWN {uri} RTSP/1.0\r\nCSeq: 5\r\nSession: {sess_id}\r\n{_method_auth("TEARDOWN", uri)}\r\n'
                    sock.sendall(td_req.encode('utf-8'))
                if '503' in s_line:
                    setup_detail = 'RTSP SETUP rejected with 503 ServerUnavailable (camera concurrent connection limit reached).'
                elif '461' in s_line:
                    setup_detail = f'RTSP SETUP rejected with 461 Unsupported Transport for {transport.upper()}.'
            except Exception as exc:
                setup_detail = f'SETUP probe warning: {mask_secrets(str(exc))}'

        try:
            sock.close()
        except Exception:
            pass

        codecs = list(dict.fromkeys(re.findall(r'a=rtpmap:\d+\s+([A-Za-z0-9_-]+)/', text)))
        if '401' in first_line:
            return {
                'tcp_ok': True, 'rtsp_ok': False, 'status_code': 'auth_failed',
                'auth_scheme': auth_scheme, 'auth_ok': False,
                'latency_ms': tcp_latency, 'rtsp_response': first_line, 'codecs': codecs,
                'detail': f'RTSP {auth_scheme} authentication failed (401 Unauthorized). Check camera username/password.',
            }
        if '404' in first_line:
            return {
                'tcp_ok': True, 'rtsp_ok': False, 'status_code': 'stream_not_found',
                'auth_scheme': auth_scheme, 'auth_ok': True,
                'latency_ms': tcp_latency, 'rtsp_response': first_line, 'codecs': codecs,
                'detail': f'RTSP stream path "{path}" not found (404). Verify stream1/stream2 path.',
            }
        if '503' in first_line or (setup_status and '503' in setup_status):
            return {
                'tcp_ok': True, 'rtsp_ok': False, 'status_code': 'server_busy',
                'auth_scheme': auth_scheme, 'auth_ok': True,
                'latency_ms': tcp_latency, 'rtsp_response': setup_status or first_line, 'codecs': codecs,
                'setup_status': setup_status, 'play_status': play_status,
                'detail': setup_detail or 'Camera returned RTSP 503 ServerUnavailable (concurrent stream limit reached).',
            }
        if setup_status and '461' in setup_status:
            return {
                'tcp_ok': True, 'rtsp_ok': False, 'status_code': 'rtsp_transport_error',
                'auth_scheme': auth_scheme, 'auth_ok': True,
                'latency_ms': tcp_latency, 'rtsp_response': setup_status, 'codecs': codecs,
                'setup_status': setup_status,
                'detail': setup_detail or f'Camera rejected {transport.upper()} transport (461).',
            }
        if '200' in first_line:
            return {
                'tcp_ok': True, 'rtsp_ok': True, 'status_code': 'rtsp_ok',
                'auth_scheme': auth_scheme, 'auth_ok': True,
                'latency_ms': tcp_latency, 'rtsp_response': first_line, 'codecs': codecs,
                'setup_status': setup_status, 'play_status': play_status,
                'detail': f'RTSP DESCRIBE succeeded ({first_line}, auth={auth_scheme}). Codecs: {", ".join(codecs) if codecs else "unknown"}',
            }
        if not first_line:
            return {
                'tcp_ok': True, 'rtsp_ok': False, 'status_code': 'rtsp_transport_error',
                'auth_scheme': auth_scheme, 'auth_ok': False,
                'latency_ms': tcp_latency, 'rtsp_response': '', 'codecs': [],
                'detail': 'TCP port 554 accepted connection, but no RTSP response received.',
            }
        return {
            'tcp_ok': True, 'rtsp_ok': False, 'status_code': 'rtsp_transport_error',
            'auth_scheme': auth_scheme, 'auth_ok': False,
            'latency_ms': tcp_latency, 'rtsp_response': first_line, 'codecs': codecs,
            'detail': f'Unexpected RTSP response: {first_line}',
        }
    except ConnectionResetError:
        try:
            sock.close()
        except Exception:
            pass
        return {
            'tcp_ok': True, 'rtsp_ok': False, 'status_code': 'connection_reset',
            'auth_scheme': auth_scheme, 'auth_ok': False,
            'latency_ms': tcp_latency, 'codecs': [],
            'detail': 'Camera reset TCP connection during RTSP DESCRIBE handshake.',
        }
    except Exception as e:
        try:
            sock.close()
        except Exception:
            pass
        return {
            'tcp_ok': True, 'rtsp_ok': False, 'status_code': 'rtsp_transport_error',
            'auth_scheme': auth_scheme, 'auth_ok': False,
            'latency_ms': tcp_latency, 'codecs': [],
            'detail': f'RTSP handshake error: {mask_secrets(str(e))}',
        }


def analyze_network(
    rtsp_ip: str,
    rtsp_port: int,
    management_ip: str = '',
    subnet_mask: str = '255.255.255.0',
    gateway: str = '',
    local_nets: list = None,
):
    local_nets = local_nets if local_nets is not None else get_local_ipv4_networks()
    same_subnet = False
    is_private_ip = None
    camera_subnet_cidr = None
    gateway_in_subnet = None
    notes = []
    warnings = []

    try:
        cam_ip = ipaddress.IPv4Address(rtsp_ip)
        is_private_ip = cam_ip.is_private
        if not is_private_ip:
            warnings.append(
                f'RTSP IP {rtsp_ip} is outside RFC1918 private IPv4 ranges (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16). Verify campus IT assignment before altering.'
            )

        try:
            cam_net = ipaddress.IPv4Network(f'{rtsp_ip}/{subnet_mask}', strict=False)
            camera_subnet_cidr = str(cam_net)
        except Exception:
            cam_net = None

        for iface in local_nets:
            if iface.get('cidr'):
                try:
                    if cam_ip in ipaddress.IPv4Network(iface['cidr'], strict=False):
                        same_subnet = True
                        break
                except Exception:
                    pass

        if cam_net and gateway:
            try:
                gw_ip = ipaddress.IPv4Address(gateway)
                gateway_in_subnet = gw_ip in cam_net
                if not gateway_in_subnet:
                    notes.append(
                        f'Camera gateway {gateway} is outside its configured {camera_subnet_cidr} subnet. Same-subnet traffic still works without a gateway, but cross-VLAN routing will fail unless corrected.'
                    )
            except Exception:
                notes.append(f'Configured gateway "{gateway}" is not a valid IPv4 address.')

        if management_ip and management_ip != rtsp_ip:
            notes.append(f'Management web IP ({management_ip}) is tracked separately from RTSP stream IP ({rtsp_ip}).')

        if same_subnet:
            notes.append(f'AI host has a local interface in {camera_subnet_cidr}; direct Layer-2 communication is available.')
        else:
            notes.append(f'AI host has no interface in {camera_subnet_cidr or rtsp_ip}; communication depends on campus L3 routing/VLAN.')
    except Exception:
        notes.append(f'Camera host "{rtsp_ip}" is non-IPv4 or hostname; subnet analysis skipped.')

    return {
        'management_ip': management_ip or None,
        'rtsp_ip': rtsp_ip,
        'rtsp_port': rtsp_port,
        'subnet_mask': subnet_mask,
        'gateway': gateway or None,
        'camera_subnet_cidr': camera_subnet_cidr,
        'gateway_in_camera_subnet': gateway_in_subnet,
        'is_rfc1918_private': is_private_ip,
        'local_interfaces': local_nets,
        'local_same_subnet': same_subnet,
        'routing_mode': 'direct_l2_subnet' if same_subnet else 'l3_routed_or_vlan',
        'warnings': warnings,
        'note': ' '.join(notes),
    }


def _check_codec_support(codecs: list, ffmpeg_caps: dict, codec_preference: str = 'auto'):
    upper = [c.upper() for c in (codecs or [])]
    uses_h265 = any('265' in c or 'HEVC' in c for c in upper)
    uses_h264 = any('264' in c or 'AVC' in c for c in upper)

    if not ffmpeg_caps.get('opencv_ffmpeg_available'):
        return False, 'OpenCV was built without FFmpeg Video I/O support.'
    if uses_h265 and not ffmpeg_caps.get('h265_decoder_available'):
        return False, 'Camera stream advertises H.265/HEVC, but no H.265 decoder is available in FFmpeg.'
    if uses_h264 and not ffmpeg_caps.get('h264_decoder_available'):
        return False, 'Camera stream advertises H.264, but no H.264 decoder is available in FFmpeg.'
    if codec_preference == 'h264' and uses_h265 and not uses_h264:
        return True, 'Camera is streaming H.265 while H.264 is preferred; test H.264 in camera UI for lower CPU load.'
    return True, 'Compatible FFmpeg decoder available.'


def run_camera_diagnostics(
    role: str,
    rtsp_url: str,
    management_ip: str = '',
    subnet_mask: str = '255.255.255.0',
    gateway: str = '',
    transport: str = 'tcp',
    codec_preference: str = 'auto',
    connect_timeout_ms: int = 8000,
    read_timeout_ms: int = 5000,
    scope: str = 'all',
    active_worker_state: dict = None,
):
    """Run non-destructive network, RTSP, codec, and decoder diagnostics without disrupting live streams."""
    parsed = validate_rtsp_url(rtsp_url)
    local_nets = get_local_ipv4_networks()
    ffmpeg_caps = check_ffmpeg_capabilities()

    report = {
        'role': role,
        'scope': scope,
        'checked_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'masked_url': parsed.get('masked_url', mask_rtsp_url(rtsp_url)),
        'url_valid': parsed['valid'],
        'has_credentials': parsed.get('has_credentials', False),
        'placeholder_credentials': parsed.get('placeholder_credentials', False),
        'transport': transport,
        'codec_preference': codec_preference,
        'local_interfaces': local_nets,
        'ffmpeg': ffmpeg_caps,
        'recommended_camera_profile': RECOMMENDED_BASELINE_PROFILE,
        'subnet_analysis': {},
        'tcp_check': {},
        'rtsp_check': {},
        'decoder_check': {},
        'checks': {},
        'overall_status': 'error',
        'overall_state': 'disconnected',
        'diagnosis_code': '',
        'recommendations': [],
    }

    if not parsed['valid']:
        report['diagnosis_code'] = parsed['error_code']
        report['overall_state'] = 'rtsp_unavailable'
        report['recommendations'].append(parsed['message'])
        return report

    host = parsed['host']
    port = parsed['port']
    net_info = analyze_network(host, port, management_ip, subnet_mask, gateway, local_nets)
    report['subnet_analysis'] = net_info
    report['recommendations'].extend(net_info.get('warnings', []))

    if parsed['placeholder_credentials']:
        report['recommendations'].append(
            'URL still uses placeholder USERNAME/PASSWORD; if the camera enforces RTSP authentication, configure real credentials in Settings or .env.'
        )

    # Probe TCP + RTSP handshake (for network scope, still verify TCP reachability cleanly)
    is_worker_live = bool(active_worker_state and active_worker_state.get('running') and active_worker_state.get('status') == 'connected')
    probe = probe_rtsp_handshake(
        host,
        port,
        parsed['path'],
        '' if parsed['placeholder_credentials'] else parsed['username'],
        '' if parsed['placeholder_credentials'] else parsed['password'],
        timeout_s=max(1.5, min(6.0, connect_timeout_ms / 1000.0)),
        probe_setup_play=bool(scope in ('rtsp', 'decoder', 'all') and not is_worker_live),
        transport=transport,
    )

    report['tcp_check'] = {
        'reachable': probe.get('tcp_ok', False),
        'port': port,
        'latency_ms': probe.get('latency_ms'),
        'status_code': probe.get('status_code'),
        'detail': probe.get('detail'),
    }

    report['checks']['network_reachability'] = {
        'ok': bool(probe.get('tcp_ok')) or net_info['local_same_subnet'],
        'detail': net_info['note'],
    }
    report['checks']['tcp_port'] = {
        'ok': probe.get('tcp_ok', False),
        'detail': probe.get('detail'),
        'latency_ms': probe.get('latency_ms'),
    }

    if not probe.get('tcp_ok'):
        report['overall_status'] = 'unreachable'
        report['overall_state'] = 'network_unreachable'
        report['diagnosis_code'] = probe.get('status_code', 'network_unreachable')
        if not net_info['local_same_subnet']:
            report['recommendations'].append(
                f'Connect this Mac to {net_info.get("camera_subnet_cidr") or "the camera subnet"} or verify campus VLAN/firewall permits TCP {port} to {host}.'
            )
        report['recommendations'].append(probe.get('detail', 'Verify camera power and Ethernet link.'))
        return report

    if scope == 'network':
        report['overall_status'] = 'healthy'
        report['overall_state'] = 'connected'
        report['diagnosis_code'] = 'network_tcp_ok'
        return report

    codecs = probe.get('codecs', [])
    report['rtsp_check'] = {
        'ok': probe.get('rtsp_ok', False),
        'status_code': probe.get('status_code'),
        'auth_scheme': probe.get('auth_scheme', 'none'),
        'auth_ok': probe.get('auth_ok', False),
        'response': probe.get('rtsp_response', ''),
        'setup_status': probe.get('setup_status'),
        'play_status': probe.get('play_status'),
        'codecs': codecs,
        'detail': probe.get('detail'),
    }
    report['checks']['rtsp_auth'] = {
        'ok': probe.get('auth_ok', False),
        'detail': f"Scheme: {probe.get('auth_scheme', 'none')} — {'OK' if probe.get('auth_ok') else 'Failed (401)'}",
    }
    report['checks']['rtsp_describe'] = {
        'ok': probe.get('rtsp_ok', False),
        'detail': probe.get('detail'),
    }
    if probe.get('setup_status') or is_worker_live:
        setup_line = probe.get('setup_status') or 'Active stream connected'
        play_line = probe.get('play_status')
        report['checks']['rtsp_setup_play'] = {
            'ok': bool(probe.get('rtsp_ok') or is_worker_live) and ('503' not in setup_line and '461' not in setup_line),
            'detail': f"SETUP: {setup_line}" + (f" · PLAY: {play_line}" if play_line else ''),
        }
    report['checks']['codec_detection'] = {
        'ok': len(codecs) > 0,
        'detail': f'Detected SDP codec(s): {", ".join(codecs)}' if codecs else 'No SDP video codec parsed',
    }

    if not probe.get('rtsp_ok'):
        code = probe.get('status_code', 'rtsp_transport_error')
        report['overall_status'] = 'rtsp_error'
        report['overall_state'] = 'authentication_failed' if code == 'auth_failed' else 'rtsp_unavailable'
        report['diagnosis_code'] = code
        report['recommendations'].append(probe.get('detail', 'Verify RTSP stream path and credentials.'))
        return report

    if scope == 'rtsp':
        report['overall_status'] = 'healthy'
        report['overall_state'] = 'connected'
        report['diagnosis_code'] = 'rtsp_ok'
        return report

    # Decoder check: inspect FFmpeg support first
    dec_ok, dec_msg = _check_codec_support(codecs, ffmpeg_caps, codec_preference)
    report['checks']['ffmpeg_decoder'] = {'ok': dec_ok, 'detail': dec_msg}
    if not dec_ok:
        report['decoder_check'] = {'ok': False, 'status_code': 'decoder_unavailable', 'detail': dec_msg}
        report['overall_status'] = 'decoder_error'
        report['overall_state'] = 'decoder_unavailable'
        report['diagnosis_code'] = 'decoder_unavailable'
        report['recommendations'].append(dec_msg)
        report['recommendations'].append('Switch camera stream codec to H.264 (1920x1080, 15 FPS, TCP) or install H.265 FFmpeg support.')
        return report

    # Do NOT interrupt an already-connected live stream or trigger camera 503 stream limits
    if active_worker_state and active_worker_state.get('running') and active_worker_state.get('status') == 'connected' and not active_worker_state.get('stale_stream'):
        res_str = active_worker_state.get('resolution', '—')
        fps_val = active_worker_state.get('fps', 0.0)
        lat_val = active_worker_state.get('latency_ms', 0.0)
        fresh_ms = active_worker_state.get('frame_freshness_ms')
        report['decoder_check'] = {
            'ok': True,
            'status_code': 'ok_live_worker',
            'latency_ms': lat_val,
            'resolution': res_str,
            'fps': fps_val,
            'detail': f'Live worker actively decoding {res_str} at {fps_val} FPS (no competing stream opened).',
        }
        report['checks']['frame_decode'] = {'ok': True, 'detail': f'Active live frame ({res_str})'}
        report['checks']['frame_freshness'] = {'ok': True, 'detail': f'Last frame {fresh_ms} ms ago' if fresh_ms is not None else 'Fresh'}
        report['checks']['capture_fps'] = {'ok': fps_val > 0, 'detail': f'{fps_val} FPS'}
        report['overall_status'] = 'healthy'
        report['overall_state'] = 'connected'
        report['diagnosis_code'] = 'ok'
        return report

    # Non-live decoder probe using explicit OpenCV FFmpeg backend and configured timeouts
    effective_url = rtsp_url
    if parsed['placeholder_credentials']:
        effective_url = f'rtsp://{host}:{port}{parsed["path"]}'

    tr = transport if transport in ('tcp', 'udp') else 'tcp'
    open_ms = max(8000, int(connect_timeout_ms))
    read_ms = max(8000, int(read_timeout_ms))
    connect_us = open_ms * 1000
    t0 = time.time()
    cap = None
    try:
        for idx, opts in enumerate((
            f'rtsp_transport;{tr}|stimeout;{connect_us}|analyzeduration;1500000|probesize;1500000',
            f'rtsp_transport;{tr}|stimeout;{connect_us}',
        )):
            os.environ['OPENCV_FFMPEG_CAPTURE_OPTIONS'] = opts
            attempt_cap = cv2.VideoCapture(effective_url, cv2.CAP_FFMPEG)
            if hasattr(cv2, 'CAP_PROP_OPEN_TIMEOUT_MSEC'):
                attempt_cap.set(cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, open_ms)
            if hasattr(cv2, 'CAP_PROP_READ_TIMEOUT_MSEC'):
                attempt_cap.set(cv2.CAP_PROP_READ_TIMEOUT_MSEC, read_ms)
            if attempt_cap.isOpened() or idx == 1:
                cap = attempt_cap
                break
            attempt_cap.release()

        if not cap.isOpened():
            decode_ms = round((time.time() - t0) * 1000, 1)
            msg = (
                f'RTSP DESCRIBE succeeded ({", ".join(codecs) or "unknown"}), but FFmpeg/OpenCV VideoCapture failed to open SETUP/PLAY '
                f'(camera may have reached concurrent stream limit [503] or rejected {tr.upper()} transport).'
            )
            report['decoder_check'] = {'ok': False, 'status_code': 'decoder_open_failed', 'latency_ms': decode_ms, 'detail': msg}
            report['checks']['frame_decode'] = {'ok': False, 'detail': msg}
            report['overall_status'] = 'decoder_error'
            report['overall_state'] = 'rtsp_unavailable'
            report['diagnosis_code'] = 'decoder_open_failed'
            report['recommendations'].append('Close other RTSP viewers (like VLC) if the camera limits concurrent connections, or switch camera encoding to H.264.')
            return report

        ok, frame = cap.read()
        decode_ms = round((time.time() - t0) * 1000, 1)
        if not ok or frame is None or frame.size == 0:
            report['decoder_check'] = {
                'ok': False,
                'status_code': 'no_frames_received',
                'latency_ms': decode_ms,
                'detail': 'Stream opened, but no valid video frame was decoded within read timeout.',
            }
            report['checks']['frame_decode'] = {'ok': False, 'detail': 'No frames received within read timeout'}
            report['overall_status'] = 'decoder_error'
            report['overall_state'] = 'no_frames_received'
            report['diagnosis_code'] = 'no_frames_received'
            report['recommendations'].append('Increase GOP/keyframe frequency (15-30 frames) or switch camera profile to H.264 1920x1080 @ 15 FPS.')
            return report

        h, w = frame.shape[:2]
        report['decoder_check'] = {
            'ok': True,
            'status_code': 'ok',
            'latency_ms': decode_ms,
            'resolution': f'{w}x{h}',
            'detail': f'Decoded video frame successfully ({w}x{h}) in {decode_ms} ms.',
        }
        report['checks']['frame_decode'] = {'ok': True, 'detail': f'Decoded {w}x{h} in {decode_ms} ms'}
        report['checks']['frame_freshness'] = {'ok': True, 'detail': 'Fresh frame decoded'}
        report['checks']['capture_fps'] = {'ok': True, 'detail': 'Single-frame diagnostic ok'}
        report['overall_status'] = 'healthy'
        report['overall_state'] = 'connected'
        report['diagnosis_code'] = 'ok'
        if any('265' in c.upper() or 'HEVC' in c.upper() for c in codecs):
            report['recommendations'].append(
                'Camera is streaming H.265/HEVC. Decoding succeeded, though H.264 (1920x1080 @ 15 FPS) lowers CPU usage if needed.'
            )
        return report
    finally:
        if cap is not None:
            cap.release()


def probe_onvif_endpoint(ip_or_url: str, timeout: float = 2.0) -> dict:
    """
    Lightweight ONVIF Device Service HTTP SOAP probe (GetSystemDateAndTime, unauthenticated ONVIF check).
    Checks candidate ONVIF endpoints (or explicit URL) without altering camera settings.
    """
    if not ip_or_url:
        return {'supported': False, 'detail': 'No IP or ONVIF endpoint provided'}

    candidates = []
    if str(ip_or_url).startswith('http://') or str(ip_or_url).startswith('https://'):
        candidates.append(ip_or_url)
    else:
        host = str(ip_or_url).strip()
        for port in (80, 8080, 8000):
            candidates.append(f'http://{host}:{port}/onvif/device_service')

    soap_body = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">'
        '<s:Body xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
        '<GetSystemDateAndTime xmlns="http://www.onvif.org/ver10/device/wsdl"/>'
        '</s:Body></s:Envelope>'
    ).encode('utf-8')

    last_err = ''
    for url in candidates:
        req = urllib.request.Request(
            url,
            data=soap_body,
            headers={'Content-Type': 'application/soap+xml; charset=utf-8'},
            method='POST',
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                txt = resp.read(8192).decode('utf-8', errors='ignore')
                if 'Envelope' in txt or 'SystemDateAndTime' in txt or resp.status == 200:
                    return {
                        'supported': True,
                        'endpoint': url,
                        'status_code': resp.status,
                        'detail': f'ONVIF device service responded (HTTP {resp.status}) at {url}',
                    }
        except urllib.error.HTTPError as he:
            if he.code in (401, 405, 500):
                # 401/500 SOAP fault confirms an ONVIF/SOAP endpoint is listening
                return {
                    'supported': True,
                    'endpoint': url,
                    'status_code': he.code,
                    'detail': f'ONVIF endpoint detected at {url} (HTTP {he.code})',
                }
            last_err = f'HTTP {he.code}'
        except Exception as exc:
            last_err = str(exc)

    return {
        'supported': False,
        'endpoint': None,
        'detail': f'ONVIF SOAP probe did not match on standard ports ({last_err or "no response"})',
    }


def discover_onvif_cameras(timeout: float = 1.6) -> dict:
    """
    Send a WS-Discovery UDP multicast Probe (239.255.255.250:3702) for ONVIF NetworkVideoTransmitter devices.
    Returns any discovered XAddrs / IPs cleanly; returns empty list if campus VLAN blocks multicast.
    """
    msg_id = uuid.uuid4()
    probe_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" '
        'xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" '
        'xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" '
        'xmlns:dn="http://www.onvif.org/ver10/network/wsdl">'
        '<e:Header>'
        f'<w:MessageID>uuid:{msg_id}</w:MessageID>'
        '<w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>'
        '<w:Action a:mustUnderstand="true" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>'
        '</e:Header>'
        '<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>'
        '</e:Envelope>'
    ).encode('utf-8')

    discovered = {}
    note = ''
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
        sock.settimeout(0.4)
        sock.sendto(probe_xml, ('239.255.255.250', 3702))
        deadline = time.time() + max(0.5, min(timeout, 4.0))
        while time.time() < deadline:
            try:
                data, addr = sock.recvfrom(8192)
            except socket.timeout:
                continue
            xml_text = data.decode('utf-8', errors='ignore')
            xaddrs_match = re.findall(r'<[^>]*XAddrs[^>]*>([^<]+)<', xml_text)
            scopes_match = re.findall(r'<[^>]*Scopes[^>]*>([^<]+)<', xml_text)
            xaddrs = xaddrs_match[0].strip().split() if xaddrs_match else []
            ip = addr[0]
            discovered[ip] = {
                'ip_address': ip,
                'onvif_endpoint': xaddrs[0] if xaddrs else f'http://{ip}/onvif/device_service',
                'xaddrs': xaddrs,
                'scopes': scopes_match[0].strip() if scopes_match else '',
            }
    except Exception as exc:
        note = f'WS-Discovery multicast unavailable: {exc}'
    finally:
        sock.close()

    devices = list(discovered.values())
    if not devices and not note:
        note = 'No ONVIF WS-Discovery responses within timeout (multicast may be filtered by campus VLAN; manual RTSP registration works reliably).'
    return {'ok': True, 'devices': devices, 'count': len(devices), 'note': note}

