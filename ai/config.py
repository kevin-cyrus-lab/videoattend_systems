import os
import re
from dotenv import load_dotenv

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.abspath(os.path.join(BASE_DIR, '..'))

# Load root .env first, then ai/.env if present (never creates .env automatically)
load_dotenv(os.path.join(ROOT_DIR, '.env'))
load_dotenv(os.path.join(BASE_DIR, '.env'), override=False)

DATA_DIR = os.environ.get('DATA_DIR', '')
PHOTOS_DIR = os.path.join(DATA_DIR, 'uploads', 'photos') if DATA_DIR else os.path.join(ROOT_DIR, 'server', 'uploads', 'photos')
CACHE_FILE = os.path.join(DATA_DIR, 'students_cache.json') if DATA_DIR else os.path.join(BASE_DIR, 'students_cache.json')
DET_MODEL = os.path.join(BASE_DIR, 'face_detection_yunet_2023mar.onnx')
REC_MODEL = os.path.join(BASE_DIR, 'face_recognition_sface_2021dec.onnx')

BACKEND_URL = os.environ.get('BACKEND_URL', f"http://127.0.0.1:{os.environ.get('PORT', '3000')}")
AI_PORT = int(os.environ.get('AI_PORT', '5050'))
INTERNAL_SERVICE_SECRET = os.environ.get('INTERNAL_SERVICE_SECRET', '')

DEFAULT_SETTINGS = {
    'recognition_threshold': float(os.environ.get('RECOGNITION_THRESHOLD', '0.42')),
    'recognition_margin': float(os.environ.get('RECOGNITION_MARGIN', '0.04')),
    'min_face_score': float(os.environ.get('MIN_FACE_SCORE', '0.72')),
    'min_face_size_px': int(os.environ.get('MIN_FACE_SIZE_PX', '36')),
    'blur_threshold': float(os.environ.get('BLUR_THRESHOLD', '22.0')),
    'low_light_luma_threshold': float(os.environ.get('LOW_LIGHT_LUMA_THRESHOLD', '55.0')),
    'enhance_low_light': os.environ.get('ENHANCE_LOW_LIGHT', 'true').lower() == 'true',
    'inference_interval_ms': int(os.environ.get('INFERENCE_INTERVAL_MS', '250')),
    'event_cooldown_seconds': int(os.environ.get('EVENT_COOLDOWN_SECONDS', '20')),
    'track_expiry_seconds': float(os.environ.get('TRACK_EXPIRY_SECONDS', '6.0')),
    'confirmation_frames': int(os.environ.get('CONFIRMATION_FRAMES', '2')),
    'store_unknown_thumbnails': os.environ.get('STORE_UNKNOWN_THUMBNAILS', 'false').lower() == 'true',
    'test_mode_enabled': os.environ.get('TEST_MODE_ENABLED', 'false').lower() == 'true',
    'rtsp_connect_timeout_ms': int(os.environ.get('RTSP_CONNECT_TIMEOUT_MS', '8000')),
    'rtsp_read_timeout_ms': int(os.environ.get('RTSP_READ_TIMEOUT_MS', '8000')),
    'rtsp_stale_frame_seconds': float(os.environ.get('RTSP_STALE_FRAME_SECONDS', '5.0')),
    'campus_timezone': os.environ.get('CAMPUS_TIMEZONE', 'Asia/Kolkata'),
    'connection_profile': os.environ.get('CONNECTION_PROFILE', 'low_latency'),
}

CONNECTION_PROFILES = {
    'normal': {
        'label': 'Normal (Balanced)',
        'buffer_size': 2,
        'ffmpeg_flags': 'rtsp_transport;{tr}|stimeout;{us}|max_delay;500000|analyzeduration;2000000|probesize;2000000',
        'preview_max_width': 720,
        'preview_jpeg_quality': 72,
        'preview_idle_fps': 12.0,
        'inference_interval_ms': 250,
        'stale_frame_seconds': 5.0,
        'backoff_initial_s': 2.0,
        'backoff_max_s': 30.0,
    },
    'low_latency': {
        'label': 'Low Latency',
        'buffer_size': 1,
        'ffmpeg_flags': 'rtsp_transport;{tr}|stimeout;{us}|fflags;nobuffer|flags;low_delay|analyzeduration;1500000|probesize;1500000',
        'preview_max_width': 720,
        'preview_jpeg_quality': 70,
        'preview_idle_fps': 15.0,
        'inference_interval_ms': 200,
        'stale_frame_seconds': 5.0,
        'backoff_initial_s': 1.5,
        'backoff_max_s': 20.0,
    },
    'high_stability': {
        'label': 'High Stability',
        'buffer_size': 3,
        'ffmpeg_flags': 'rtsp_transport;{tr}|stimeout;{us}|max_delay;1000000',
        'preview_max_width': 720,
        'preview_jpeg_quality': 72,
        'preview_idle_fps': 10.0,
        'inference_interval_ms': 300,
        'stale_frame_seconds': 7.0,
        'backoff_initial_s': 3.0,
        'backoff_max_s': 45.0,
    },
    'resource_saving': {
        'label': 'Resource Saving',
        'buffer_size': 2,
        'ffmpeg_flags': 'rtsp_transport;{tr}|stimeout;{us}|max_delay;500000|analyzeduration;2000000|probesize;2000000',
        'preview_max_width': 480,
        'preview_jpeg_quality': 62,
        'preview_idle_fps': 6.0,
        'inference_interval_ms': 450,
        'stale_frame_seconds': 6.0,
        'backoff_initial_s': 3.0,
        'backoff_max_s': 30.0,
    },
}

DEFAULT_CAMERAS = {
    'entry': {
        'role': 'entry',
        'name': os.environ.get('ENTRY_CAMERA_NAME', 'Entry Camera'),
        'ip_address': os.environ.get('ENTRY_CAMERA_IP', '172.33.15.101'),
        'management_ip': os.environ.get('ENTRY_CAMERA_MANAGEMENT_IP', '192.168.1.227'),
        'subnet_mask': os.environ.get('ENTRY_CAMERA_SUBNET_MASK', '255.255.255.0'),
        'gateway': os.environ.get('ENTRY_CAMERA_GATEWAY', '172.33.13.1'),
        'transport': os.environ.get('ENTRY_CAMERA_TRANSPORT', 'tcp'),
        'codec_preference': os.environ.get('ENTRY_CAMERA_CODEC', 'auto'),
        'connect_timeout_ms': int(os.environ.get('RTSP_CONNECT_TIMEOUT_MS', '8000')),
        'read_timeout_ms': int(os.environ.get('RTSP_READ_TIMEOUT_MS', '5000')),
        'rtsp_url': os.environ.get('ENTRY_CAMERA_URL', 'rtsp://USERNAME:PASSWORD@172.33.15.101:554/stream1'),
        'enabled': True,
    },
    'exit': {
        'role': 'exit',
        'name': os.environ.get('EXIT_CAMERA_NAME', 'Exit Camera'),
        'ip_address': os.environ.get('EXIT_CAMERA_IP', '172.33.15.102'),
        'management_ip': os.environ.get('EXIT_CAMERA_MANAGEMENT_IP', '192.168.1.244'),
        'subnet_mask': os.environ.get('EXIT_CAMERA_SUBNET_MASK', '255.255.255.0'),
        'gateway': os.environ.get('EXIT_CAMERA_GATEWAY', '172.33.15.1'),
        'transport': os.environ.get('EXIT_CAMERA_TRANSPORT', 'tcp'),
        'codec_preference': os.environ.get('EXIT_CAMERA_CODEC', 'auto'),
        'connect_timeout_ms': int(os.environ.get('RTSP_CONNECT_TIMEOUT_MS', '8000')),
        'read_timeout_ms': int(os.environ.get('RTSP_READ_TIMEOUT_MS', '5000')),
        'rtsp_url': os.environ.get('EXIT_CAMERA_URL', 'rtsp://USERNAME:PASSWORD@172.33.15.102:554/stream1'),
        'enabled': True,
    },
}

_RTSP_CRED_RE = re.compile(r'(rtsp://)([^:@/\s]+):([^@/\s]*)@', re.IGNORECASE)


def mask_rtsp_url(url: str) -> str:
    if not url:
        return ''
    return _RTSP_CRED_RE.sub(r'\1****:****@', str(url))


def mask_secrets(text: str) -> str:
    if not text:
        return ''
    return _RTSP_CRED_RE.sub(r'\1****:****@', str(text))
