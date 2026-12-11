"""Independent, immutable image/comment captures. Text recognition never implies diagram understanding."""
import concurrent.futures, datetime, hashlib, json, pathlib, re, select, shutil, subprocess, sys, tempfile, time, urllib.parse
from capture_source import run, ReadError
from parse_sources import normalize
from lark_identity import is_lark_host
import xml.etree.ElementTree as ET

DOCUMENT_ATTACHMENT_LIMIT = 80 * 1024 * 1024
VIDEO_NAME = re.compile(r'\.(?:mp4|mov|m4v|webm|mkv|avi|wmv|mpeg|mpg)(?:\.zip)?$', re.I)

def original_file_link(source, component):
    url = urllib.parse.urlsplit(source.get('url', ''))
    anchor = component.get('containerBlockId') or component.get('sourceBlockId')
    if (url.scheme != 'https' or not is_lark_host(url.hostname)
            or url.username or url.password or not re.fullmatch(r'/(?:docx|wiki)/[\w-]+/?', url.path)
            or not re.fullmatch(r'[\w-]+', anchor or '')):
        return None
    return urllib.parse.urlunsplit((url.scheme, url.netloc, url.path, '', anchor))

def retain_large_file(result, size, link):
    if size is None or size <= DOCUMENT_ATTACHMENT_LIMIT:
        return False
    result['sourceSize'] = size
    if link and (VIDEO_NAME.search(result.get('name') or '') or (result.get('mime') or '').startswith('video/')):
        result.update(representation='source_link', sourceLink=link)
        return True
    raise RuntimeError(f'附件原件为 {size} 字节，超过单文件 80 MiB 归档上限')

def now():return datetime.datetime.now(datetime.timezone.utc).isoformat()
def reply_text(reply):
    out=[]
    for e in (reply.get('content') or {}).get('elements') or []:
        t=e.get('type');v=e.get(t) or {}
        if t=='text_run':out.append(v.get('text',''))
        elif t=='person':out.append('@'+v.get('name',v.get('user_name',v.get('user_id',''))))
        elif t=='docs_link':out.append(v.get('title',v.get('url','')))
    return ''.join(out)
def comment_block(thread):
    if (thread.get('relation') or {}).get('content_deleted'):return None
    try:
        values=json.loads((thread.get('relation') or {}).get('relation','{}'))
        found=next((v.get('positionInfo',{}).get('blockID') for v in values.values() if isinstance(v,dict) and v.get('positionInfo',{}).get('blockID')),None)
        if found:return found
    except Exception:pass
    extra=thread.get('extra')
    if isinstance(extra,dict) and isinstance(extra.get('content_anchor_id'),str) and extra['content_anchor_id'].strip():
        return extra['content_anchor_id'].strip()
    for reply in (thread.get('reply_list') or {}).get('replies') or []:
        r_extra=reply.get('extra') if isinstance(reply,dict) else None
        if isinstance(r_extra,dict) and isinstance(r_extra.get('content_anchor_id'),str) and r_extra['content_anchor_id'].strip():
            return r_extra['content_anchor_id'].strip()
    return None

def format_comment_time(value):
    if value is None or value == '':return ''
    try:
        n=float(value)
        dt=datetime.datetime.fromtimestamp(n/1000 if n>1e11 else n,datetime.timezone(datetime.timedelta(hours=8)))
        return dt.strftime('%Y-%m-%d %H:%M:%S')
    except (ValueError,TypeError,OverflowError):
        return str(value).strip()

def format_comment_thread(thread):
    replies=(thread.get('reply_list') or {}).get('replies') or []
    lines=[]
    for r in replies:
        if not isinstance(r,dict):continue
        body=(r.get('text') or '').strip()
        if not body:continue
        author_obj=r.get('author') if isinstance(r.get('author'),dict) else {}
        author=r.get('user_name') or r.get('author_name') or author_obj.get('name') or r.get('user_id') or ''
        stamp=format_comment_time(r.get('create_time') or r.get('update_time'))
        meta=' '.join(part for part in (str(author).strip(),stamp) if part)
        lines.append(f'[{meta}] {body}' if meta else body)
    if not lines:return ''
    solved=thread.get('is_solved')
    if isinstance(solved,bool):
        status_tag='[已解决]' if solved else '[未解决]'
        return status_tag+'\n'+'\n'.join(lines)
    return '\n'.join(lines)

def read_comment_page(args):
    for wait in (2,8,20):
        try:return run(args)
        except ReadError as error:
            failure=error.safe_error
            if str(failure.get('code')) not in ('99991400','429') and failure.get('subtype')!='rate_limit':raise
            time.sleep(wait)
    return run(args)

def comments(kind,token):
    threads={};original=[];errors=[]
    for whole,solved in [(False,False),(True,False),(False,True),(True,True)]:
        params={'file_token':token,'file_type':kind,'is_solved':solved,'is_whole':whole,'page_size':100,'user_id_type':'open_id'}
        if kind=='docx':params['need_relation']=True
        seen=set()
        try:
            while True:
                result=read_comment_page(['drive','file.comments','list','--params',json.dumps(params)]);response=result['data']
                original.append({'params':dict(params),'response':result.get('original',result)})
                rows=response.get('items')
                if 'items' in response and rows is None and response.get('has_more') is False:rows=[]
                if not isinstance(rows,list):raise RuntimeError('评论分页列表缺失')
                for t in rows:
                    t=json.loads(json.dumps(t));replies=(t.get('reply_list') or {}).get('replies') or []
                    completion_known=isinstance(t.get('has_more'),bool) or isinstance((t.get('reply_list') or {}).get('has_more'),bool)
                    # Some platform versions omit reply pagination flags on comment rows.
                    # Read the authoritative replies endpoint instead of guessing completeness.
                    if not completion_known or t.get('has_more') or (t.get('reply_list') or {}).get('has_more'):
                        rp={'file_token':token,'file_type':kind,'comment_id':t['comment_id'],'page_size':100,'user_id_type':'open_id'};rs=set();all_replies={}
                        while True:
                            result=read_comment_page(['drive','file.comment.replys','list','--params',json.dumps(rp)]);page=result['data']
                            original.append({'comment_id':t['comment_id'],'params':dict(rp),'replyPage':result.get('original',result)})
                            replies_page=page.get('items')
                            if 'items' in page and replies_page is None and page.get('has_more') is False:replies_page=[]
                            if not isinstance(replies_page,list):raise RuntimeError('评论回复分页列表缺失')
                            for reply in replies_page:all_replies[reply['reply_id']]=reply
                            if page.get('has_more') is False:break
                            if page.get('has_more') is not True:raise RuntimeError('评论回复分页完整性字段缺失')
                            pt=page.get('page_token');
                            if not pt or pt in rs:raise RuntimeError('评论回复分页中断')
                            rs.add(pt);rp['page_token']=pt
                        replies=list(all_replies.values())
                    replies=json.loads(json.dumps(replies))
                    for reply in replies:reply['text']=reply_text(reply)
                    t['reply_list']={'replies':replies};t['blockId']=comment_block(t);threads[t['comment_id']]=t
                if response.get('has_more') is False:break
                if response.get('has_more') is not True:raise RuntimeError('评论分页完整性字段缺失')
                pt=response.get('page_token')
                if not pt or pt in seen:raise RuntimeError('评论分页中断')
                seen.add(pt);params['page_token']=pt
        except Exception as e:errors.append(str(e))
    return list(threads.values()),original,errors

def _apply_ocr_result(item, ocr, error_message='文字识别失败，可查看原图'):
    if isinstance(ocr, dict) and ocr.get('ok'):
        asset_version = item.get('version') or (item.get('asset') or '').split('.')[0]
        item['ocr'] = {
            'method': ocr.get('method') or 'macOS Vision',
            'capturedAt': now(),
            'lines': ocr.get('lines', []),
            'assetVersion': asset_version,
        }
        item.pop('ocrError', None)
    else:
        item['ocrError'] = error_message
    width, height = item.get('width'), item.get('height')
    if (
        isinstance(width, int)
        and isinstance(height, int)
        and width < 72
        and height < 72
        and item.get('type') != 'whiteboard'
        and not item.get('ocr', {}).get('lines')
    ):
        item['decorative'] = True
    else:
        item.pop('decorative', None)

OCR_BATCH_CHUNK_SIZE = 16
OCR_STREAM_FIRST_TIMEOUT = 150
OCR_STREAM_ITEM_TIMEOUT = 90


def _supports_stdin_stream(ocr_bin):
    return ocr_bin.name == 'ocr_linux.py' or (ocr_bin.name == 'image-ocr' and sys.platform != 'darwin')


def _stop_proc(proc):
    if proc is None:
        return
    try:
        if proc.stdin and not proc.stdin.closed:
            proc.stdin.close()
    except Exception:
        pass
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
    except Exception:
        pass


def _run_ocr_streaming(ocr_bin, unique_paths, results_by_path, item_timeout=OCR_STREAM_ITEM_TIMEOUT):
    """Run one persistent streaming OCR worker so ONNX models load once per document."""
    cmd = [sys.executable, str(ocr_bin), '--stdin'] if ocr_bin.suffix == '.py' else [str(ocr_bin), '--stdin']
    proc = None
    first_after_start = True
    try:
        for path_str in unique_paths:
            if proc is None or proc.poll() is not None:
                _stop_proc(proc)
                proc = subprocess.Popen(
                    cmd,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    bufsize=1,
                )
                first_after_start = True
            try:
                proc.stdin.write(path_str + '\n')
                proc.stdin.flush()
            except Exception:
                _stop_proc(proc)
                proc = None
                continue
            wait = max(item_timeout, OCR_STREAM_FIRST_TIMEOUT) if first_after_start else item_timeout
            first_after_start = False
            ready, _, _ = select.select([proc.stdout], [], [], wait)
            if not ready:
                _stop_proc(proc)
                proc = None
                continue
            line = proc.stdout.readline()
            if not line:
                _stop_proc(proc)
                proc = None
                continue
            try:
                parsed = json.loads(line.strip())
                if isinstance(parsed, dict):
                    results_by_path[parsed.get('path') or path_str] = parsed
            except Exception:
                pass
    finally:
        _stop_proc(proc)


def _parse_ocr_lines(stdout_text, chunk_paths, results_by_path):
    if isinstance(stdout_text, bytes):
        stdout_text = stdout_text.decode('utf-8', errors='replace')
    raw_lines = [line.strip() for line in (stdout_text or '').splitlines() if line.strip()]
    parsed_lines = []
    for line in raw_lines:
        try:
            parsed_lines.append(json.loads(line))
        except Exception:
            parsed_lines.append(None)
    for idx, parsed in enumerate(parsed_lines):
        if not isinstance(parsed, dict):
            continue
        path_key = parsed.get('path')
        if isinstance(path_key, str) and path_key in chunk_paths:
            results_by_path[path_key] = parsed
        elif len(parsed_lines) == len(chunk_paths) and idx < len(chunk_paths):
            results_by_path[chunk_paths[idx]] = parsed

def run_ocr_batch(entries, binary=None, chunk_size=OCR_BATCH_CHUNK_SIZE, stream=None):
    """Run image-ocr in a persistent stream (Linux) or bounded chunks for (media_dict, asset_path, error_message) tuples."""
    if not entries:
        return
    ocr_bin = pathlib.Path(binary) if binary is not None else pathlib.Path(__file__).with_name('image-ocr')
    if not ocr_bin.exists():
        for item, _, _ in entries:
            width, height = item.get('width'), item.get('height')
            if (
                isinstance(width, int)
                and isinstance(height, int)
                and width < 72
                and height < 72
                and item.get('type') != 'whiteboard'
                and not item.get('ocr', {}).get('lines')
            ):
                item['decorative'] = True
        return
    unique_paths = list(dict.fromkeys(str(path) for _, path, _ in entries))
    step = max(1, int(chunk_size or OCR_BATCH_CHUNK_SIZE))
    results_by_path = {}
    use_stream = _supports_stdin_stream(ocr_bin) if stream is None else bool(stream)
    if use_stream:
        try:
            _run_ocr_streaming(ocr_bin, unique_paths, results_by_path)
        except Exception:
            pass
    else:
        for start in range(0, len(unique_paths), step):
            chunk = unique_paths[start : start + step]
            try:
                timeout = max(120, min(720, 45 * len(chunk)))
                completed = subprocess.run([str(ocr_bin), *chunk], capture_output=True, text=True, timeout=timeout)
                _parse_ocr_lines(completed.stdout, chunk, results_by_path)
            except subprocess.TimeoutExpired as exc:
                _parse_ocr_lines(exc.stdout, chunk, results_by_path)
            except Exception:
                pass
    # Fall back per-file only for paths still missing after stream/chunked batch output.
    single_cmd = [sys.executable, str(ocr_bin)] if ocr_bin.suffix == '.py' else [str(ocr_bin)]
    for path_str in unique_paths:
        if path_str in results_by_path:
            continue
        try:
            single = subprocess.run([*single_cmd, path_str], capture_output=True, text=True, timeout=120)
            results_by_path[path_str] = json.loads((single.stdout or '').strip().splitlines()[0])
        except Exception:
            results_by_path[path_str] = None
    for item, path, err_msg in entries:
        _apply_ocr_result(item, results_by_path.get(str(path)), error_message=err_msg)


def _is_rate_limit_media_error(error):
    failure = getattr(error, 'safe_error', None) or {}
    code = str(failure.get('code') or '')
    subtype = str(failure.get('subtype') or '')
    message = str(failure.get('message') or '')
    return (
        code in ('429', '99991400')
        or subtype == 'rate_limit'
        or bool(re.search(r'rate[_ -]?limit|too many requests|限流|频率', message, re.I))
    )


def media_one(c,assets,*,run_ocr=True,retry_waits=(1.5, 4, 10)):
    m={**c,'capturedAt':now()};token=c.get('token') or c.get('src')
    if not token or not re.fullmatch(r'[A-Za-z0-9_-]+',token):return {**m,'error':'图片缺少可读取标识'}
    try:
        with tempfile.TemporaryDirectory(prefix='luli-media-') as tmp:
            from collect_archive import CliReadError,cli_result,image_dimensions,resource_path
            def fetch(action,filename,extra=()):
                for wait in (*retry_waits, None):
                    try:
                        return cli_result(['docs',action,'--token',token,'--output',filename,*extra],tmp,timeout=90)['data']
                    except CliReadError as error:
                        if wait is None or not _is_rate_limit_media_error(error):
                            raise
                        time.sleep(wait)
            if c['type']=='whiteboard':
                response=fetch('+media-download','asset',['--type','whiteboard'])
            else:
                try:
                    response=fetch('+media-preview','preview')
                except (CliReadError,subprocess.TimeoutExpired) as error:
                    failure=getattr(error,'safe_error',{})
                    if not isinstance(error,subprocess.TimeoutExpired) and not (
                        str(failure.get('code')) in ('500','502','503','504') or failure.get('subtype')=='server_error'
                    ):raise
                    response=fetch('+media-download','original')
            path=resource_path(response['saved_path'],pathlib.Path(tmp))
            data=path.read_bytes();mime=response.get('content_type','').split(';')[0]
            if data.startswith(b'\x89PNG\r\n\x1a\n'):mime='image/png'
            elif data.startswith(b'\xff\xd8\xff'):mime='image/jpeg'
            elif data.startswith((b'GIF87a',b'GIF89a')):mime='image/gif'
            elif data.startswith(b'RIFF') and data[8:12]==b'WEBP':mime='image/webp'
            extensions={'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp','image/gif':'.gif'}
            if mime not in extensions:raise RuntimeError('该图片格式尚不能在本地阅读')
            digest=hashlib.sha256(data).hexdigest();name=digest+extensions[mime];dest=assets/name
            if not dest.exists():dest.write_bytes(data);dest.chmod(0o400)
            m.update(asset=name,mime=mime,size=len(data),version=digest)
            dims=image_dimensions(data)
            if dims:m.update(width=dims[0],height=dims[1])
            if run_ocr:
                run_ocr_batch([(m, dest, '文字识别失败，可查看原图')])
            return m
    except Exception as e:return {**m,'error':str(e)[:200]}

def capture_document_file(source, component, previous, assets):
    declared_size = component.get('declaredSize')
    same_token = previous.get('token') == component.get('token')
    matching_size = (declared_size is None or previous.get('size') == declared_size
                     or previous.get('representation') == 'platform_preview')
    if same_token and previous.get('asset') and matching_size:
        return {**previous, **component}
    result = {**component, 'capturedAt': now()}
    try:
        token = component.get('token')
        if not re.fullmatch('[a-zA-Z0-9_-]+', token or ''):
            raise RuntimeError('附件标识缺失')
        link = original_file_link(source, component)
        if link:
            result['sourceLink'] = link
        # A measured size belongs to the same immutable Feishu file only.
        known_size = previous.get('sourceSize') if same_token and declared_size is None else declared_size
        if retain_large_file(result, known_size, link):
            return result
        from collect_archive import cli_result, resource_path
        with tempfile.TemporaryDirectory(prefix='luli-doc-attachment-') as tmp:
            directory = pathlib.Path(tmp)
            try:
                info = cli_result(['docs', '+media-download', '--token', token, '--output', 'attachment'], directory)['data']
            except Exception as error:
                if str(getattr(error, 'safe_error', {}).get('code')) != '403':
                    raise
                info = cli_result(['docs', '+media-preview', '--token', token, '--output', 'attachment-preview'], directory)['data']
                result['representation'] = 'platform_preview'
            path = resource_path(info['saved_path'], directory)
            size = path.stat().st_size
            preview = result.get('representation') == 'platform_preview'
            if not size or (not preview and declared_size is not None and size != declared_size):
                raise RuntimeError('下载文件为空或大小与飞书原件不符')
            if preview and size > DOCUMENT_ATTACHMENT_LIMIT:
                raise RuntimeError('平台预览超过单文件 80 MiB 归档上限')
            if not preview and retain_large_file(result, size, link):
                return result
            digest = hashlib.sha256()
            with path.open('rb') as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                    digest.update(chunk)
            checksum = digest.hexdigest()
            dest = assets / (checksum + '.bin')
            if not dest.exists():
                shutil.copyfile(path, dest)
                dest.chmod(0o400)
            result.update(asset=dest.name, size=size, version=checksum,
                          mime=info.get('content_type') or component.get('mime') or 'application/octet-stream')
    except Exception as error:
        result.update(archiveState='pending', error=str(error)[:400])
    return result

def acquire_files(normalized, data_root, parts):
    all_components = normalized.get('components', [])
    for component in all_components:
        if component.get('nativeBlock', {}).get('block_type') == 23:
            component['type'] = 'file'
    coverage = normalized['source'].setdefault('coverage', {})
    unread = coverage.setdefault('unread', {})
    unread.pop('file', None)
    remaining = sum(c['type'] == 'source' for c in all_components)
    if remaining:
        unread['source'] = remaining
    else:
        unread.pop('source', None)
    if 'attachments' not in parts:
        return
    components = [c for c in all_components if c['type'] == 'file']
    previous = {row.get('id'): row for row in normalized.get('attachments', [])}
    # Older snapshots can already contain the platform size in their saved XML.
    xml = normalized.get('original', {}).get('xml')
    if xml and any(c.get('declaredSize') is None for c in components):
        from native_docx import file_metadata
        sources = {e.get('id'): e for e in ET.fromstring('<root>' + xml + '</root>').iter('source')}
        for component in components:
            if component.get('declaredSize') is None:
                key = component.get('sourceBlockId') or component['id']
                component.update(file_metadata(component, sources.get(key)))
    assets = pathlib.Path(data_root) / 'raw' / 'assets'
    assets.mkdir(parents=True, exist_ok=True)
    files = [capture_document_file(normalized['source'], c, previous.get(c['id'], {}), assets)
             for c in components]
    old_rows = []
    if normalized.get('documentRepresentation') != 'native-current-v1':
        # Legacy representations can include attachments outside the component table.
        current = {c['id'] for c in components}
        old_rows = [row for row in normalized.get('attachments', []) if row.get('id') not in current]
    normalized['attachments'] = old_rows + files
    linked = sum(row.get('representation') == 'source_link' for row in files)
    if linked:
        coverage['linkedVideoAttachments'] = linked
    else:
        coverage.pop('linkedVideoAttachments', None)
    failed = sum(not row.get('asset') and row.get('representation') != 'source_link' for row in files)
    if failed:
        unread['file'] = failed

def enrich(source,normalized,data_root,parts=None,reuse_comments=False,*,defer_attachments=False):
    parts=set(parts) if parts is not None else {'body','comments','images','attachments'}
    assets=pathlib.Path(data_root)/'raw'/'assets';assets.mkdir(parents=True,exist_ok=True)
    path=urllib.parse.urlparse(source['url']).path.strip('/').split('/');kind,token=path[:2]
    if kind=='wiki':
        node=run(['wiki','+node-get','--node-token',source['url']])['data'];kind=node['obj_type'];token=node['obj_token']
    if source.get('nativeToken') and (source['nativeToken'] != token or source.get('nativeKind') != {'sheets':'sheet','base':'bitable'}.get(kind,kind)):
        raise RuntimeError('补采时原入口指向已变更，停止采集')

    if kind=='sheets':kind='sheet'
    prior_comment_coverage=normalized.get('source',{}).get('coverage',{}).get('commentsRead',{})
    if reuse_comments:
        threads=normalized.get('comments',[]);original=normalized.get('original',{}).get('comments',{}).get('responses',[]);errors=[] if prior_comment_coverage.get('complete') is True else [prior_comment_coverage.get('error') or '此前评论未完整获取']
    else:threads,original,errors=comments(kind,token) if 'comments' in parts else ([],[],[])
    xml=normalized.get('original',{}).get('xml','')
    if xml and normalized.get('documentRepresentation')!='native-current-v1':
        parsed=normalize(source,xml);known={c.get('id') for c in normalized.get('components',[])}
        normalized.setdefault('components',[]).extend(c for c in parsed['components'] if c.get('id') not in known)
    comps=[c for c in normalized.get('components',[]) if c.get('type') in ('img','image','whiteboard')] if 'images' in parts else []
    # Comments can carry images independently from document body images.
    for t in threads if 'images' in parts else []:
        for reply in (t.get('reply_list') or {}).get('replies') or []:
            for i,token in enumerate((reply.get('extra') or {}).get('image_list') or []):
                if isinstance(token,str):comps.append({'type':'img','id':f"comment-image-{reply['reply_id']}-{i}",'token':token,'heading':'评论图片','commentId':t['comment_id'],'replyId':reply['reply_id']})
    old={m.get('id'):m for m in normalized.get('media',[]) if m.get('asset') and (assets/m['asset']).exists()}
    old_ocr_by_version={}
    for m in normalized.get('media',[]):
        ver=m.get('version') or (m.get('asset') or '').split('.')[0]
        ocr_val=m.get('ocr')
        if ver and isinstance(ocr_val,dict) and '\ufffd' not in json.dumps(ocr_val,ensure_ascii=False):
            old_ocr_by_version[ver]=ocr_val
    def reuse_or_capture(component):
        previous=old.get(component.get('id'))
        if not previous or (previous.get('token') or previous.get('src'))!=(component.get('token') or component.get('src')):
            captured=media_one(component,assets,run_ocr=False)
            if captured.get('asset') and not captured.get('error'):
                ver=captured.get('version') or captured['asset'].split('.')[0]
                cached_ocr=old_ocr_by_version.get(ver)
                if cached_ocr is not None:
                    captured['ocr']=cached_ocr
                    captured.pop('ocrError',None)
                    return captured, None
                return captured, '文字识别失败，可查看原图'
            return captured, None
        result={**previous,**component}
        if '\ufffd' in json.dumps(result.get('ocr',{}),ensure_ascii=False):
            result.pop('ocr',None)
            return result, '文字识别待重试，可查看原图'
        return result, None
    unique={}
    for c in comps:unique[c.get('id') or c.get('token') or c.get('src')]=c
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        captured_pairs=list(pool.map(reuse_or_capture,unique.values()))
    media=[item for item,_ in captured_pairs]
    ocr_queue=[(item, assets/item['asset'], err_msg) for item,err_msg in captured_pairs if err_msg and item.get('asset')]
    if ocr_queue:
        run_ocr_batch(ocr_queue)
    normalized['media']=media;normalized['comments']=threads
    if not reuse_comments:normalized.setdefault('original',{})['comments']={'capturedAt':now(),'scope':'all','responses':original}
    blocks=[b for b in normalized['blocks'] if b.get('type') not in ('image-ocr','comment')]
    for m in media:
        lines=m.get('ocr',{}).get('lines',[])
        if lines:blocks.append({'id':'ocr-'+m['id'],'type':'image-ocr','heading':m.get('heading','图片'),'text':'\n'.join(l['text'] for l in lines),'originBlock':m['id'],'asset':m['asset']})
    for t in threads:
        text=format_comment_thread(t)
        if text:
            c_block={'id':'comment-'+t['comment_id'],'type':'comment','heading':'评论 / '+(t.get('quote') or ''),'text':text,'originBlock':t.get('blockId'),'commentId':t['comment_id']}
            if isinstance(t.get('is_solved'),bool):c_block['isSolved']=t['is_solved']
            blocks.append(c_block)
    if xml:
        existing={b['id'] for b in blocks};order={e.get('id'):i for i,e in enumerate(ET.fromstring('<root>'+xml+'</root>').iter()) if e.get('id')}
        for m in media:
            if m['id'] not in existing and not m.get('commentId'):
                blocks.append({'id':m['id'],'type':'image','heading':m.get('heading',''),'text':'[图片] '+m.get('heading',''),'asset':m.get('asset'),**{key:m[key] for key in ('table','cellId','tableRow','tableColumn') if key in m}})
        if normalized.get('layout',{}).get('blockOrder'):order={block:i for i,block in enumerate(normalized['layout']['blockOrder'])}
        original_blocks=[b for b in blocks if b['id'] in order]
        original_blocks.sort(key=lambda b:order[b['id']])
        blocks=original_blocks+[b for b in blocks if b['id'] not in order]
    normalized['blocks']=blocks
    coverage=dict(source.get('coverage',{}));unread=dict(coverage.get('unread',{}))
    for tag in ('image','img','whiteboard'):unread.pop(tag,None)
    for m in media:
        if not m.get('asset'):unread[m['type']]=unread.get(m['type'],0)+1
    coverage.update(blocks=len(blocks),unread=unread,comments='已读取' if not errors else '部分缺失',media={'total':len(media),'saved':sum(bool(m.get('asset')) for m in media),'ocr':sum(bool(m.get('ocr')) for m in media),'capturedAt':now()},commentsRead={'count':len(threads),'replies':sum(len((t.get('reply_list') or {}).get('replies') or []) for t in threads),'complete':not errors,'scope':'all','capturedAt':now(),'error':'；'.join(errors)})
    if reuse_comments:coverage['commentsRead']={**prior_comment_coverage,'reused':True}
    if 'comments' not in parts:
        coverage['comments']='未配置获取';coverage['commentsRead']={'requested':False}
        normalized['original'].pop('comments',None)
    coverage['requestedParts']=sorted(parts)
    if 'images' not in parts:coverage['media']['requested']=False
    source={**source,'coverage':coverage,'supplementedAt':now()};normalized['source']=source
    if not defer_attachments:acquire_files(normalized,data_root,parts)
    return {'source':source,'normalized':normalized}
if __name__=='__main__':
    try:
        d=json.loads(sys.stdin.read());print(json.dumps({'ok':True,**enrich(d['source'],d['normalized'],d['dataRoot'])},ensure_ascii=False))
    except Exception as e:print(json.dumps({'ok':False,'error':str(e)[:400]},ensure_ascii=False));sys.exit(1)
