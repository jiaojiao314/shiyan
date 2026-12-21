"""Sandbox child with fixed filenames."""
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

src = Path(sys.argv[1])
rows, warnings = [], []
result = dict(rows=rows, warnings=warnings)


def save(name, obj):
    Path(name).write_text(json.dumps(obj, ensure_ascii=False, allow_nan=False))


def pdf_pages():
    import pymupdf as pdf
    from PIL import Image
    result.update(kind='pdf')
    with pdf.open(stream=src.read_bytes(), filetype='pdf') as doc:
        assert doc.is_pdf and not doc.needs_pass
        if doc.metadata.get('title'):
            result['title'] = doc.metadata['title']
        for i, page in enumerate(doc, 1):
            full, thumb = f'page-{i}.png', f'thumb-{i}.png'
            w, h = page.rect.width, page.rect.height
            scale = min(2.5, 6500/max(w,h))
            page.get_pixmap(matrix=pdf.Matrix(scale, scale)).save(full)
            with Image.open(full) as im:
                im.thumbnail((480,480))
                im.save(thumb)
            regions = []
            for x, y, r, b, text, _, kind in page.get_text('blocks'):
                if kind or not text.strip():
                    continue
                box = pdf.Rect(x,y,r,b) * page.rotation_matrix
                bbox = [round(max(0,min(1,v/n)),6) for v,n in zip(box,(w,h,w,h))]
                if bbox[0]<bbox[2] and bbox[1]<bbox[3]:
                    regions.append(dict(text=text.strip(), bbox=bbox))
            text = page.get_text()
            if not regions or '�' in text:
                warnings.append(f'page_{i}_text_layer_incomplete')
            rows.append(dict(type='page', text=text, src=full, thumb=thumb, page=i,
                             regions=regions, caption=f'第 {i} 页'))
    if warnings:
        result['grade'] = 'partial'


def article():
    result.update(kind='article')
    text = src.read_text(encoding='utf-8-sig')
    assert '\0' not in text
    md = src.suffix != '.txt'
    paragraph = []
    fence = None

    def flush():
        if paragraph:
            rows.append(dict(type='paragraph', text='\n'.join(paragraph)))
            paragraph.clear()

    for line in text.splitlines():
        heading = md and re.match(r'^ {0,3}#{1,6}\s+(.+)', line)
        marker = md and re.match(r'^ {0,3}(\x60{3,}|~{3,})', line)
        if fence:
            if line.strip().startswith(fence) and not line.strip().strip(fence[0]):
                flush()
                fence = None
            else:
                paragraph.append(line)
        elif marker:
            flush()
            fence = marker[1]
        elif heading:
            flush()
            rows.append(dict(type='heading', text=heading[1].strip()))
        elif not line.strip():
            flush()
        else:
            paragraph.append(line)
    flush()
    if md and re.search(r'!\[|<img\b',text,re.I):
        warnings.append('markdown_image_references_text_only')
        result['grade'] = 'partial'
    if rows and rows[0]['type']=='heading':
        result['title'] = rows[0]['text']


def scenes(run, media):
    import av
    import numpy as np
    meta = run(media, '-an','-vf','scdet=threshold=8,metadata=print:file=-','-f','null','-').decode()
    Path('scdet.txt').write_text(meta)
    cuts = [float(t) for t in re.findall(r'lavfi\.scd\.time=([0-9.]+)',meta)]
    frames, candidates, seen = {}, [], []
    previous = None

    def select():
        if not candidates:
            return
        lo, hi = candidates[0][0], candidates[-1][0]
        margin = min(.3,(hi-lo)/4)
        choices = [x for x in candidates if lo+margin <= x[0] <= hi-margin] or candidates
        t, _, i, gray = min(choices, key=lambda x:x[1])
        candidates.clear()
        if any(np.abs(gray-other).mean()<10 for other in seen):
            return
        seen.append(gray)
        frames[str(i)] = t

    with av.open(media,format='mov') as film:
        for i, frame in enumerate(film.decode(video=0)):
            t = frame.time
            if cuts and t >= cuts[0]-.00001:
                cuts.pop(0)
                select()
            gray = frame.reformat(width=90,height=90,format='gray').to_ndarray().astype('int16')
            motion = np.abs(gray-previous).mean() if previous is not None else 255
            sharp = np.abs(np.diff(gray,axis=0)).mean()
            candidates.append((t,motion/max(.01,sharp),i,gray))
            previous = gray
            if len(candidates)>=1800:
                select()
        select()
    assert frames
    save('frames.json',frames)
    with av.open(media,format='mov') as film:
        for i, frame in enumerate(film.decode(video=0)):
            if str(i) not in frames:
                continue
            t = frames[str(i)]
            name = f'frame-{i}.png'
            frame.to_image().save(name)
            item = dict(src=name, frame_time=t, caption=f'{t:.2f} 秒')
            result.setdefault('frames',[]).append(item)
            for cue in rows:
                if cue['start'] <= t < cue['end'] and 'src' not in cue:
                    cue.update(item)
                    break
    result.update(cover=result['frames'][0]['src'],caption=result['frames'][0]['caption'])


def speech():
    from imageio_ffmpeg import get_ffmpeg_exe
    from faster_whisper import WhisperModel
    import av
    video = src.suffix != '.m4a'
    media = 'play.mp4' if video else 'play.m4a'
    result.update(kind='video' if video else 'audio', media=media, grade='asr')
    warnings.extend(['transcoded_h264_aac' if video else 'transcoded_aac','unreviewed_asr_zh'])

    def run(source,*args):
        return subprocess.check_output([get_ffmpeg_exe(),'-nostdin','-loglevel','error','-xerror',
            '-protocol_whitelist','file','-f','mov','-enable_drefs','0','-use_absolute_path','0',
            '-i',str(source),*args])

    vision = ['-map','0:V:0','-vf','pad=ceil(iw/2)*2:ceil(ih/2)*2','-pix_fmt','yuv420p',
              '-c:v','libx264','-preset','veryfast','-crf','18','-fps_mode','vfr'] if video else ['-vn']
    run(src,*vision,'-map','0:a:0','-af','aresample=async=1:first_pts=0','-c:a','aac',
        '-map_metadata','-1','-map_chapters','-1','-movflags','+faststart',media)
    with av.open(media, format='mov') as container:
        duration = container.duration/av.time_base
    run(media,'-vn','-ac','1','-ar','16000','runtime/voice.wav')
    tiny = Path(sys.prefix).parent/'tiny'
    with (tiny/'model.bin').open('rb') as f:
        assert hashlib.file_digest(f,'sha256').hexdigest() == 'dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1'
    model = WhisperModel(str(tiny),device='cpu',compute_type='int8',cpu_threads=4,local_files_only=True)
    segments, info = model.transcribe('runtime/voice.wav',language='zh',beam_size=5,
                                      vad_filter=False,word_timestamps=True)
    result.update(duration=duration, audio_duration=info.duration)
    raw = [dict(start=s.start,end=s.end,text=s.text,words=[vars(w) for w in s.words]) for s in segments]
    save('raw.json',raw)
    for s in raw:
        start, end = max(0,s['start']), min(s['end'],duration)
        if start < end and s['text'].strip():
            rows.append(dict(type='cue',start=start,end=end,text=s['text'],raw=s['text'],
                             edited='',reviewed=False))
        else:
            warnings.append('invalid_asr_interval')
    if video:
        scenes(run, media)


def finalize_html():
    import base64
    from PIL import Image
    formats = {'.png': 'PNG', '.jpg': 'JPEG', '.gif': 'GIF', '.webp': 'WEBP'}
    result_path = Path('result.json')
    snapshot_path = Path('snapshot.html')
    tasks_path = Path('runtime/media_tasks.json')
    res = json.loads(result_path.read_text())
    snap = snapshot_path.read_text()
    tasks = json.loads(tasks_path.read_text()) if tasks_path.exists() else {'svg': [], 'figures': []}
    changed = False
    bad_files = set()
    corrupt_files = set()
    bad_data_uris = set()

    if tasks.get('svg'):
        import pymupdf as pdf
        for item in tasks['svg']:
            token = item['token']
            out_file = item['out_file']
            svg_file = Path(item['svg_file'])
            has_remote_lazy = bool(item.get('has_remote_lazy'))
            ok = False
            try:
                svg_bytes = svg_file.read_bytes()
                with pdf.open(stream=svg_bytes, filetype='svg') as doc:
                    assert len(doc) >= 1
                    page = doc[0]
                    w, h = page.rect.width, page.rect.height
                    assert w > 0 and h > 0
                    if has_remote_lazy and w <= 2 and h <= 2:
                        raise ValueError('lazy_placeholder')
                    scale = min(2.0, 4000 / max(w, h))
                    pix = page.get_pixmap(matrix=pdf.Matrix(scale, scale), alpha=True)
                    pix.save(out_file)
                with Image.open(out_file, formats=['PNG']) as im:
                    im.load()
                    pw, ph = im.size
                    assert pw > 0 and ph > 0
                    if has_remote_lazy and ((pw <= 2 and ph <= 2) or im.convert('RGBA').getchannel('A').getextrema() == (0, 0)):
                        raise ValueError('lazy_placeholder')
                b64 = base64.b64encode(Path(out_file).read_bytes()).decode('ascii')
                snap = snap.replace(f'src="{token}"', f'src="data:image/png;base64,{b64}"')
                ok = True
                changed = True
            except ValueError as e:
                Path(out_file).unlink(missing_ok=True)
                bad_files.add(out_file)
                if str(e) != 'lazy_placeholder':
                    corrupt_files.add(out_file)
            except Exception:
                Path(out_file).unlink(missing_ok=True)
                bad_files.add(out_file)
                corrupt_files.add(out_file)
            if not ok:
                snap = re.sub(r'<img\b[^>]*\bsrc="' + re.escape(token) + r'"[^>]*>', '', snap)
                changed = True

    fig_meta = {f['file']: f for f in tasks.get('figures', [])}
    for p in sorted(Path.cwd().glob('figure-*')):
        if p.name in bad_files:
            continue
        meta = fig_meta.get(p.name, {})
        has_remote_lazy = bool(meta.get('has_remote_lazy'))
        try:
            fmt = formats[p.suffix]
            with Image.open(p, formats=[fmt]) as img:
                img.load()
                w, h = img.size
                assert w > 0 and h > 0
                if has_remote_lazy and ((w <= 2 and h <= 2) or img.convert('RGBA').getchannel('A').getextrema() == (0, 0)):
                    raise ValueError('lazy_placeholder')
        except ValueError as e:
            p.unlink(missing_ok=True)
            bad_files.add(p.name)
            if str(e) != 'lazy_placeholder':
                corrupt_files.add(p.name)
            if meta.get('data_uri'):
                bad_data_uris.add(meta['data_uri'])
            changed = True
        except Exception:
            p.unlink(missing_ok=True)
            bad_files.add(p.name)
            corrupt_files.add(p.name)
            if meta.get('data_uri'):
                bad_data_uris.add(meta['data_uri'])
            changed = True

    if bad_files:
        res['rows'] = [r for r in res['rows'] if r.get('src') not in bad_files]
        for fname in sorted(bad_files):
            if fname in corrupt_files:
                res['warnings'].append('corrupt_image')
            res['warnings'].append('missing_image')
        res['grade'] = 'partial'
        for uri in bad_data_uris:
            snap = re.sub(r'<img\b[^>]*\bsrc="' + re.escape(uri) + r'"[^>]*>', '', snap)

    assert 'urn:shiyan-svg-pending:' not in snap
    if changed:
        snapshot_path.write_text(snap)
        save('result.json', res)


if src.suffix in ('.html', '.htm'):
    finalize_html()
    sys.exit(0)
elif src.suffix == '.pdf':
    pdf_pages()
elif src.suffix in ('.mp4','.mov','.m4a'):
    speech()
else:
    article()
save('result.json', result)
