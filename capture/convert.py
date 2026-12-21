"""Offline import. Only a successful exit publishes a manifest."""
import hashlib
import html as html_mod
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.parse

os.umask(0o077)
code = Path(__file__).resolve().parent
node = Path(os.environ['SHIYAN_NODE']).resolve(strict=True)
python = Path(sys.executable)


def dump(obj):
    return json.dumps(obj, allow_nan=False, ensure_ascii=False)


def digest(p):
    with p.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


class Invalid(Exception):
    pass


def check(test, reason='invalid_path'):
    if not test:
        raise Invalid(reason)


def open_path(p, directory=False):
    check(p.is_absolute() and '..' not in p.parts and len(p.parts) > 1)
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open('/', flags)
    try:
        for i, name in enumerate(p.parts[1:], 1):
            child = os.open(name, flags | (os.O_DIRECTORY if directory or i < len(p.parts)-1 else 0), dir_fd=fd)
            os.close(fd)
            fd = child
        if not directory:
            check(stat.S_ISREG(os.fstat(fd).st_mode))
        return fd
    except BaseException:
        os.close(fd)
        raise


def normalize_url(value):
    value = value.strip()
    check(value and not any(c.isspace() or c == '\\' for c in value), 'invalid_source_url')
    parts = urllib.parse.urlsplit(value)
    check(parts.scheme.lower() in ('http', 'https') and parts.hostname, 'invalid_source_url')
    check(parts.username is None and parts.password is None, 'invalid_source_url')
    check(parts.hostname.lower() != 'offline.invalid', 'invalid_source_url')
    try:
        port = parts.port
    except ValueError:
        raise Invalid('invalid_source_url')
    host = parts.hostname.lower()
    if ':' in host and not host.startswith('['):
        host = f'[{host}]'
    default_port = 80 if parts.scheme.lower() == 'http' else 443
    netloc = host if (port is None or port == default_port) else f'{host}:{port}'
    path = parts.path or '/'
    return f'{parts.scheme.lower()}://{netloc}{path}'


def parse_args(argv):
    positional = []
    source_url_raw = None
    i = 1
    while i < len(argv):
        arg = argv[i]
        if arg == '--source-url':
            check(i + 1 < len(argv) and source_url_raw is None, 'usage')
            source_url_raw = argv[i + 1]
            i += 2
        elif arg.startswith('--source-url='):
            check(source_url_raw is None, 'usage')
            source_url_raw = arg.split('=', 1)[1]
            i += 1
        elif arg.startswith('-'):
            raise Invalid('usage')
        else:
            positional.append(arg)
            i += 1
    check(len(positional) == 2, 'usage')
    if source_url_raw is None:
        env_url = os.environ.get('SHIYAN_SOURCE_URL', '').strip()
        if env_url:
            source_url_raw = env_url
    source_url = normalize_url(source_url_raw) if source_url_raw is not None else ''
    return Path(positional[0]), Path(positional[1]), source_url, (source_url_raw or '').strip()


def stage_companion_assets(src, original_path, private):
    allowed_dirs = set()
    for name in (f'{src.stem}_files', f'{src.stem}.files'):
        cand = src.parent / name
        try:
            dfd = open_path(cand, directory=True)
            os.close(dfd)
            allowed_dirs.add(name)
        except Exception:
            continue
    if not allowed_dirs:
        return
    raw_text = original_path.read_bytes().decode('utf-8', errors='ignore')
    refs = []
    seen = set()
    for m in re.finditer(r'(?i)\b(?:data-src|data-original|data-actualsrc|data-lazy-src|src)\s*=\s*(?:"([^"]+)"|\'([^\']+)\')', raw_text):
        ref = html_mod.unescape((m.group(1) or m.group(2) or '').strip())
        if ref and ref not in seen:
            seen.add(ref)
            refs.append(ref)
    if not refs:
        return
    assets_dir = private / 'local_assets'
    local_map = {}
    total_bytes = 0
    allowed_exts = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'}
    for ref in refs:
        if len(local_map) >= 200:
            break
        lower = ref.lower()
        if lower.startswith(('data:', 'http:', 'https:', '//', 'file:', 'javascript:', 'mailto:', '#', '/')):
            continue
        cleaned = ref.split('#', 1)[0].split('?', 1)[0]
        cleaned = urllib.parse.unquote(cleaned)
        if not cleaned or '\\' in cleaned or '\0' in cleaned:
            continue
        while cleaned.startswith('./'):
            cleaned = cleaned[2:]
        parts = cleaned.split('/')
        if len(parts) < 2 or any(p in ('', '.', '..') for p in parts):
            continue
        if parts[0] not in allowed_dirs:
            continue
        suffix = Path(parts[-1]).suffix.lower()
        if suffix not in allowed_exts:
            continue
        target = src.parent.joinpath(*parts)
        try:
            rfd = open_path(target)
        except Exception:
            continue
        try:
            size = os.fstat(rfd).st_size
            if size <= 0 or size > 50 * 1024 * 1024 or total_bytes + size > 200 * 1024 * 1024:
                os.close(rfd)
                continue
            assets_dir.mkdir(exist_ok=True)
            dest_name = f'asset-{len(local_map)+1}{suffix}'
            dest = assets_dir / dest_name
            fd_to_open, rfd = rfd, None
            with os.fdopen(fd_to_open, 'rb') as rf, dest.open('xb') as wf:
                shutil.copyfileobj(rf, wf)
            total_bytes += size
            local_map[ref] = f'runtime/local_assets/{dest_name}'
        except Exception:
            if rfd is not None:
                try:
                    os.close(rfd)
                except OSError:
                    pass
            continue
    if local_map:
        (private / 'local_map.json').write_text(dump(local_map))


def process(d, original, ext, src=None, source_url='', source_url_raw=''):
    private = d/'runtime'
    private.mkdir()
    if ext in ('html', 'htm') and src is not None:
        stage_companion_assets(src, d/original, private)
    env = dict.fromkeys(['HOME', 'TMPDIR', 'XDG_CACHE_HOME', 'HF_HOME', 'UV_CACHE_DIR',
                         'PIP_CACHE_DIR', 'MPLCONFIGDIR'], str(private))
    env.update(PATH='/usr/bin:/bin', LANG='en_US.UTF-8', HF_HUB_OFFLINE='1',
               HF_HUB_DISABLE_TELEMETRY='1', DO_NOT_TRACK='1', TOKENIZERS_PARALLELISM='false',
               PYTHONDONTWRITEBYTECODE='1')
    if source_url:
        env['SHIYAN_SOURCE_URL'] = source_url
    if source_url_raw:
        env['SHIYAN_SOURCE_URL_RAW'] = source_url_raw
    commands = [[python, '-IB', code/'decode.py']]
    if ext in ('html', 'htm'):
        commands.insert(0, [node, code/'singlefile.mjs'])
    allowed = [d, code, node.parent.parent, Path(sys.base_prefix).resolve(),
               '/System', '/usr', '/dev', '/private/etc', '/Library/Apple',
               '/private/var/db/timezone']
    profile = ('(version 1)(allow default)(deny network*)(deny file-read-data)(deny file-write*)'
               '(allow file-write* (subpath '+dump(str(d))+')(literal "/dev/null"))'
               '(allow file-read-data (literal "/") '+''.join('(subpath '+dump(str(x))+')' for x in allowed)+')')
    if sys.platform != 'darwin':
        raise Invalid('converter_requires_macos_sandbox')
    for command in commands:
        result = subprocess.run(['/usr/bin/sandbox-exec', '-p', profile, *command, original],
                                cwd=d, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=180, start_new_session=False)
        check(result.returncode != 42, 'verification_page')
        check(result.returncode != 43, 'invalid_html')
        check(result.returncode != 44, 'auth_required')
        check(result.returncode == 0, 'decode_failed')
    shutil.rmtree(private)
    info = d/'result.json'
    obj = json.loads(info.read_text())
    info.unlink()
    return obj


def main():
    src, out, explicit_source_url, explicit_source_url_raw = parse_args(sys.argv)
    ext = src.suffix.lower()[1:]
    check(ext in 'html htm pdf md markdown txt'.split(), 'unsupported')
    fd = open_path(out, True)
    os.fchdir(fd)
    check(Path.cwd() == out and not os.listdir(fd), 'output_not_empty')
    os.fchmod(fd, 0o700)
    original = 'original.'+ext
    with tempfile.TemporaryDirectory(prefix='.work-', dir='.') as tmp:
        d = Path(tmp).absolute()
        p = d/original
        with os.fdopen(open_path(src), 'rb') as f, p.open('xb') as w:
            shutil.copyfileobj(f, w)
        check(p.stat().st_size, 'empty')
        sha = digest(p)
        data = process(d, original, ext, src=src, source_url=explicit_source_url,
                       source_url_raw=explicit_source_url_raw)
        rows = data.pop('rows')
        check(rows, 'no_content')
        cover = next((b for b in rows if b.get('src')), {})
        for i, b in enumerate(rows, 1):
            b['id'] = {'page':'p', 'cue':'c'}.get(b['type'], 'b')+str(i)
        m = dict(slug='local-'+sha[:20], status='complete', original=original, sha256=sha,
                 title=src.stem, source_hint=src.name, source_url=explicit_source_url, author='',
                 published='', license='', summary='', cover=cover.get('src',''),
                 caption=cover.get('caption',''), warnings=[], grade='full', reviewed=False)
        m.update(data)
        if explicit_source_url and not m.get('source_url'):
            m['source_url'] = explicit_source_url
        m['complete'] = m['grade'] != 'partial'
        (d/'manifest.json').write_text(dump(m)+'\n')
        (d/'blocks.jsonl').write_text(''.join(dump(b)+'\n' for b in rows))
        (d/'provenance.txt').write_text(dump({k:m[k] for k in
            ('sha256','source_hint','source_url','grade','complete','warnings','reviewed')})+'\n')
        (d/'sha256.txt').write_text(''.join(digest(x)+'  '+x.name+'\n' for x in sorted(d.iterdir())))
        check(Path.cwd() == out and os.listdir(fd) == [d.name], 'output_changed')
        published = []
        try:
            for x in sorted(d.iterdir(), key=lambda x:x.name=='manifest.json'):
                check(x.is_file() and not x.is_symlink())
                x.chmod(0o600)
                os.link(x, x.name, dst_dir_fd=fd)
                published.append(x)
        except Exception:
            for x in reversed(published):
                if os.path.samestat(x.stat(), os.stat(x.name, dir_fd=fd, follow_symlinks=False)):
                    os.unlink(x.name, dir_fd=fd)
            raise
    print(dump(dict(status='complete', sha256=sha, grade=m['grade'], complete=m['complete'])))


try:
    main()
except Exception as e:
    print(dump(dict(status='failed', error=str(e) if isinstance(e, Invalid) else 'conversion_failed')))
    sys.exit(1)
