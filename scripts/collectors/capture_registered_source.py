"""Collect exactly one registered resource with the task's frozen policy.

No ontology or shared-identity writes. The caller validates and commits the result.
"""
import base64,datetime,json,pathlib,re,signal,sys,tempfile,os,contextlib,hashlib,shutil
from meeting_participants import attendance, directory, meeting_for_minutes, meeting_timing, read_attendance
from capture_source import capture
from collect_archive import chat,cli_result,parse_time,resource,resource_path,sha,coverage_complete
from native_components import acquire as acquire_components
from feishu_dictionary import annotate as annotate_dictionary

def call(args,cwd):return cli_result(args,cwd)['data']
def dictionary_reader(cwd):
    def read(method,path,payload,timeout):
        args=['api',method,path]
        if payload is not None:args.extend(['--data','-'])
        return cli_result(args,cwd,timeout=timeout,input_data=json.dumps(payload,ensure_ascii=False) if payload is not None else None)['data']
    return read
def inside_target(target,window):
    return parse_time(window['start']) <= parse_time(target['createdAt']) < parse_time(window['end'])

def iso(value):return parse_time(value).isoformat()

@contextlib.contextmanager
def capture_workspace():
    previous=os.getcwd()
    with tempfile.TemporaryDirectory(prefix='luli-scoped-capture-') as directory:
        try:
            os.chdir(directory)
            yield pathlib.Path(directory)
        finally:os.chdir(previous)

def transcript_blocks(text):
    blocks=[];current=None
    for line in text.splitlines():
        cleaned=line.strip().strip('*').strip()
        match=re.match(r'^(.*?)\s+(?:(\d{1,2}):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$',cleaned)
        label=match[1].strip().strip('*').strip() if match else ''
        if match and label and not re.fullmatch(r'\d{4}[-/.]\d{1,2}[-/.]\d{1,2}',label):
            if current:blocks.append(current)
            hours=int(match[2]) if match[2] is not None else 0
            minutes=int(match[3])
            seconds=float(match[4])
            current={'id':'transcript-'+str(len(blocks)+1),'type':'transcript','speakerId':label,'speaker':label,
                     'startMs':round((hours*3600+minutes*60+seconds)*1000),'text':''}
        elif current:current['text']+=('\n' if current['text'] else '')+line
        elif line.strip():blocks.append({'id':'metadata-'+str(len(blocks)+1),'type':'meeting-metadata','text':line})
    if current:blocks.append(current)
    for index,block in enumerate(blocks[:-1]):
        if 'startMs' in block and 'startMs' in blocks[index+1]:block['endMs']=blocks[index+1]['startMs']
    return blocks

def artifact_text(data,cwd):
    value=data.get('transcript')
    if isinstance(value,str):return value
    path=data.get('transcript_file') or data.get('saved_path')
    return resource(path,cwd).decode('utf-8') if path else ''

def has_speech(blocks):
    return any(row['type']=='transcript' and row['text'].strip() for row in blocks)

def empty_minutes_transcript(blocks):
    # A minutes export can contain only its date/duration and an empty keywords heading.
    header=r'\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [A-Z]+\s*\|\s*(?:\d+\s*(?:h|min|s)\s*)+'
    return all(row['type']=='meeting-metadata' and
               (re.fullmatch(header,row['text'].strip()) or row['text'].strip() in ('Keywords:', '关键词：'))
               for row in blocks)

def clean_note_markdown(content):
    text = str(content or '')
    text = re.sub(r'<title>.*?</title>', '', text, flags=re.S)
    text = re.sub(r'<blockquote>.*?</blockquote>', '', text, count=1, flags=re.S)
    text = re.sub(r'<whiteboard\b[^>]*>.*?</whiteboard>', '', text, flags=re.S)
    text = re.sub(r'<cite\b[^>]*\buser-name="([^"]+)"[^>]*></cite>', r'\1 ', text)
    text = re.sub(r'^>\s*智能会议纪要由\s*AI\s*生成[^\n]*\n?', '', text, flags=re.M)
    text = re.sub(r'\n{3,}', '\n\n', text).strip()
    return text

def extract_note_lead_summary(note_markdown):
    if not note_markdown:
        return None
    lines = [line.strip() for line in note_markdown.splitlines() if line.strip()]
    lead = []
    for line in lines:
        if re.match(r'^#{1,6}\s+', line):
            continue
        cleaned = re.sub(r'^[📢📝✅•\-\*]+\s*', '', line)
        cleaned = re.sub(r'\*\*([^*]+)\*\*', r'\1', cleaned).strip()
        if not cleaned or cleaned.startswith('智能会议纪要由'):
            continue
        lead.append(cleaned)
        if sum(len(part) for part in lead) >= 140 or len(lead) >= 2:
            break
    result = ' '.join(lead).strip()
    return result[:240] if result else None

def extract_note_participants(content):
    found = {}
    for open_id, name in re.findall(r'<cite\b[^>]*user-id="(ou_[^"]+)"[^>]*user-name="([^"]+)"', str(content or '')):
        if open_id and name:
            found[open_id] = name
    return [{'id': oid, 'name': name} for oid, name in found.items()]

def read_note_parts(note,parts,cwd,raw,warnings):
    blocks=[]; summary=None; summary_text=None; note_markdown=None; info={}
    try:
        data=call(['note','+detail','--note-id',str(note)],cwd)
        info=data.get('note',data)
        if info.get('note_id') not in (None,'',note,str(note)):
            raise RuntimeError('纪要结果与指定会议不一致')
        raw['note']=data
    except Exception as error:
        warnings.append(str(error)[:400])
        return blocks,summary,summary_text,note_markdown,info
    if 'summary' in parts and info.get('note_doc_token'):
        try:
            document=call(['docs','+fetch','--doc',info['note_doc_token'],'--doc-format','markdown'],cwd)
            content=(document.get('document') or {}).get('content','')
            if content.strip():
                raw['summaryDocument']=summary=document
                note_markdown=clean_note_markdown(content)
                summary_text=extract_note_lead_summary(note_markdown) or note_markdown[:240]
        except Exception as error:warnings.append(str(error)[:400])
    if 'transcript' in parts:
        try:
            if info.get('note_display_type')=='unified':
                raw['noteTranscript']=call(['note','+transcript','--note-id',str(note)],cwd)
                blocks=transcript_blocks(artifact_text(raw['noteTranscript'],cwd))
            elif info.get('verbatim_doc_token'):
                raw['verbatim']=call(['docs','+fetch','--doc',info['verbatim_doc_token'],'--doc-format','markdown'],cwd)
                blocks=transcript_blocks(raw['verbatim']['document']['content'])
        except Exception as error:warnings.append(str(error)[:400])
    return blocks,summary,summary_text,note_markdown,info

def meeting(source,policy,cwd,staging_root=None,previous=None,identity=None,targeted=False):
    parts=set(policy['parts']);raw={};warnings=[];blocks=[];summary=None;summary_text=None;note_markdown=None;note_info={};minute=source.get('minuteToken');note=None;metadata={};participants={}
    absent=set()
    read=lambda args:call(args,cwd)
    meeting_id=source.get('meetingId')
    if not meeting_id and minute and (identity and not targeted or 'roster' in parts):
        try:meeting_id=meeting_for_minutes(source,read)
        except Exception:warnings.append('未能核对妙记关联的会议')
    if meeting_id and (source.get('meetingId') or parts & {'transcript','summary'}):
        data=call(['vc','+detail','--meeting-ids',meeting_id],cwd);rows=data.get('meetings')
        if not isinstance(rows,list) or len(rows)!=1:raise RuntimeError('会议查询没有返回唯一指定记录')
        detail=rows[0]
        if str(detail.get('meeting_id',detail.get('id','')))!=meeting_id:raise RuntimeError('会议结果与登记身份不一致')
        if not source.get('meetingId') and detail.get('minute_token')!=minute:
            raise RuntimeError('关联会议的妙记与登记来源不一致')
        metadata={key:detail[key] for key in ('meeting_id','id','topic','start_time','end_time','note_id','minute_token','hint') if key in detail}
        minute=detail.get('minute_token') or minute;note=detail.get('note_id');raw['meeting']=metadata
        hint=str(detail.get('hint') or '').lower()
        no_minute_confirmed=(not minute) and ('no minute file' in hint or bool(note))
        no_note_confirmed=(not note) and ('note_id not found' in hint)
        if no_minute_confirmed:
            absent.add('recording')
        if no_note_confirmed and no_minute_confirmed:
            absent.update({'transcript','summary','recording'})
    if meeting_id and (not targeted or 'roster' in parts):
        try:
            info=read_attendance(meeting_id,read)
            raw['participants']=info
            _,participants=attendance(info)
            if identity:
                roster=directory(info,identity,minute,source.get('participantDirectory'),read)
                participants['participantDirectory']=roster
                if roster['unresolvedOnRead']:warnings.append(f"本次通讯录查询未取得 {roster['unresolvedOnRead']} 个参会账号的姓名")
        except Exception as error:participants={'participantCountBasis':'unknown','participantError':str(error)[:300]}
    text_parts=parts & {'transcript','summary'}
    if note and text_parts:
        blocks,summary,summary_text,note_markdown,note_info=read_note_parts(note,text_parts,cwd,raw,warnings)
    if minute:
        flags=(['--transcript'] if 'transcript' in parts else [])+(['--summary'] if 'summary' in parts and summary is None else [])
        if flags:
            try:
                data=call(['minutes','+detail','--minute-tokens',minute,*flags,'--output-dir','artifacts'],cwd);raw['minutes']=data
                rows=data.get('minutes')
                if not isinstance(rows,list) or len(rows)!=1 or rows[0].get('minute_token')!=minute:raise RuntimeError('妙记结果与指定来源不一致')
                info=rows[0];artifacts=info.get('artifacts') or {}
                if not note and info.get('note_id'):
                    note=info['note_id']
                    blocks,summary,summary_text,note_markdown,note_info=read_note_parts(note,text_parts,cwd,raw,warnings)
                vc_hint=str(metadata.get('hint') or '').lower()
                no_note=not note and (('note_id' in info and not info['note_id']) or 'note_id not found' in vc_hint)
                if 'summary' in parts and summary is None and isinstance(artifacts.get('summary'),str):
                    value=artifacts['summary']
                    if value.strip():summary=summary_text=value.strip()
                    elif no_note:absent.add('summary')
                elif 'summary' in parts and summary is None and no_note:
                    absent.add('summary')
                if 'transcript' in parts and any(key in artifacts for key in ('transcript','transcript_file','saved_path')):
                    minutes_blocks=transcript_blocks(artifact_text(artifacts,cwd))
                    if has_speech(minutes_blocks) or not blocks:
                        blocks=minutes_blocks
                        raw['transcriptOrigin']={'provider':'lark-minutes','minuteToken':minute,'timeline':'recording_elapsed'}
                    supplied=isinstance(artifacts.get('transcript'),str) or artifacts.get('transcript_file') or artifacts.get('saved_path')
                    if no_note and supplied and empty_minutes_transcript(blocks):absent.add('transcript')
                metadata.setdefault('topic',info.get('title'))
            except Exception as error:warnings.append(str(error)[:400])
    media=[];assets={};recording='not_requested'
    if 'recording' in parts:
        existing=next((item for item in (previous or {}).get('media',[]) if item.get('asset') and item.get('minuteToken')==minute and item.get('type')=='recording'),None) if not targeted else None
        if existing:media=[existing];recording='acquired'
        elif minute:
            try:
                data=cli_result(['minutes','+download','--minute-tokens',minute,'--output-dir','media'],cwd,timeout=1200)['data']
                rows=data.get('downloads') or [data]
                if len(rows)!=1 or rows[0].get('minute_token')!=minute:raise RuntimeError('录音结果与指定妙记不一致')
                item=rows[0];path=pathlib.Path(item.get('saved_path') or '');path=path if path.is_absolute() else cwd/path;path=path.resolve()
                if not path.is_relative_to(cwd.resolve()) or not path.is_file():raise RuntimeError('录制文件不在本次采集目录')
                if path.stat().st_size>2*1024*1024*1024:raise RuntimeError('录制文件超过单次 2 GB 接收容量，未保存媒体')
                suffix=pathlib.Path(item['saved_path']).suffix.lower().lstrip('.')
                if suffix not in ('mp4','m4a','mp3','wav','ogg','flac','webm'):raise RuntimeError('媒体格式尚未支持')
                digest=hashlib.sha256()
                with path.open('rb') as stream:
                    for chunk in iter(lambda:stream.read(1024*1024),b''):digest.update(chunk)
                checksum=digest.hexdigest();asset=checksum+'.'+suffix
                if staging_root:
                    target=pathlib.Path(staging_root)/asset;shutil.copyfile(path,target);target.chmod(0o400);assets[asset]={'staged':True,'size':path.stat().st_size}
                else:
                    if path.stat().st_size>80*1024*1024:raise RuntimeError('直接调用未配置媒体暂存，请通过资料采集服务接收大文件')
                    assets[asset]=path.read_bytes()
                recording='acquired'
                media=[{'id':'recording-'+checksum[:24],'asset':asset,'type':'recording','mime':{'mp4':'video/mp4','m4a':'audio/mp4','mp3':'audio/mpeg','wav':'audio/wav','ogg':'audio/ogg','flac':'audio/flac','webm':'video/webm'}[suffix],'size':path.stat().st_size,'minuteToken':minute}]
            except Exception as error:recording='unavailable';warnings.append(str(error)[:400])
        elif 'recording' in absent:recording='absent'
        else:recording='unknown'
    if not has_speech(blocks) and isinstance(note_markdown,str) and note_markdown.strip():
        topic_heading=metadata.get('topic') or source.get('title') or '会议纪要'
        blocks=[b for b in blocks if b.get('type')!='note-summary']+[
            {'id':'note-summary-1','type':'note-summary','heading':f'{topic_heading} / [飞书智能纪要]',
             'text':'[飞书智能纪要]\n'+note_markdown.strip(),'origin':'feishu_smart_note'}
        ]
    acquired={'transcript':'acquired' if has_speech(blocks) else 'unavailable','summary':'acquired' if summary is not None else 'unavailable','recording':recording,
              'roster':'acquired' if raw.get('participants',{}).get('participants') else 'unavailable'}
    for part in list(acquired):
        if part not in parts:acquired[part]='not_requested'
        elif part in absent and acquired[part] != 'acquired':acquired[part]='absent'
    complete=all(acquired[part] in ('acquired','absent') for part in parts)
    meeting_artifacts={
        'hasNote':bool(note),
        'noteId':note,
        'noteDocToken':note_info.get('note_doc_token'),
        'noteDisplayType':note_info.get('note_display_type'),
        'hasMinute':bool(minute),
        'minuteToken':minute,
        'hasRecording':recording=='acquired',
        'hasTranscript':has_speech(blocks),
    }
    source_meta={'title':metadata.get('topic') or source['title'],'coverage':{'complete':complete,'parts':acquired,'warnings':warnings},'meeting':metadata,'minuteToken':minute,'meetingArtifacts':meeting_artifacts,**participants}
    source_meta['transcriptOrigin']=raw.get('transcriptOrigin',{'provider':'lark-note' if note else 'unknown','timeline':'not_verified'})
    if metadata.get('start_time'):
        source_meta['publishedAt']=iso(metadata['start_time'])
        if metadata.get('end_time'):source_meta['durationMs']=round((parse_time(metadata['end_time'])-parse_time(metadata['start_time'])).total_seconds()*1000)
    for key,value in meeting_timing(raw.get('participants',{})).items():
        source_meta.setdefault(key,value)
    roster_members=list(participants.get('participantDirectory',{}).get('members',[]))
    if not roster_members and raw.get('summaryDocument'):
        roster_members=extract_note_participants((raw['summaryDocument'].get('document') or {}).get('content',''))
    people=[{'openId':p['id'],'aliases':[p['name']],'account':{**identity,'openId':p['id']}} if identity else {'openId':p['id'],'aliases':[p['name']]}
            for p in roster_members if p.get('name')]
    return {'source':source_meta,'blocks':blocks,'media':media,'comments':[],'attachments':[],'components':[],'people':people,
            'original':raw,'derived':{'provider':'Feishu','summary':summary,'summaryText':summary_text,'noteMarkdown':note_markdown,'noteSummaryOrigin':'飞书智能纪要' if note_markdown else ('飞书妙记总结' if summary_text else None)}},assets

def collect(item):
    source=dict(item['source']);policy=item['policy'];kind=source['kind'];parts=set(policy['parts']);assets={}
    reuse_document=kind=='document' and item.get('repairSnapshot',{}).get('documentRepresentation')=='native-current-v1'
    with capture_workspace() as cwd:
        if item.get('captureIdentityContext'):
            from lark_identity import context,default_tenant
            identity_context=context(source.get('tenant') or default_tenant())
        else:identity_context=None
        if kind=='document' and source.get('bitable'):
            if parts!={'body'}:raise RuntimeError('多维表格视图只支持获取字段和记录')
            normalized=capture(source)['normalized']
        elif kind=='document':
            reused_assets=set()
            previous=item.get('previousSnapshot') or item.get('repairSnapshot') or {}
            if item.get('requireFreshParts') and not item.get('repairSnapshot'):
                if previous.get('source', {}).get('id') != source.get('id'):
                    previous={}
            if previous:
                from synced_native import stage_existing
                reused_assets=stage_existing(previous,str(cwd),item.get('assetSourceRoot'))
            if item.get('repairSnapshot') and item['repairSnapshot'].get('documentRepresentation')=='native-current-v1':
                normalized=item['repairSnapshot'];normalized['source']={**normalized['source'],'capturedAt':datetime.datetime.now(datetime.timezone.utc).isoformat()}
                from synced_native import stage_existing
                reused_assets=stage_existing(normalized,str(cwd),item.get('assetSourceRoot'))
                from document_metadata import check
                online=check(source)
                if normalized['source'].get('revision') is None or str(online['revision'])!=str(normalized['source']['revision']):raise RuntimeError('原文已更新或旧修订号未知，请先获取最新正文后再补取组件')
                if identity_context:
                    from lark_identity import qualify_native_people
                    qualify_native_people(normalized,identity_context,lambda args:call(args,cwd))
            else:
                result=capture({**source,'dataRoot':str(cwd),'captureParts':list(parts),'reuseMedia':previous.get('media',[]),'reuseAttachments':previous.get('attachments',[])},defer_attachments=True);normalized=result['normalized']
            if previous.get('original',{}).get('browserCaptures') and str(previous['source'].get('revision'))==str(normalized['source'].get('revision')):
                resolved={c['id']:c for c in previous.get('components',[]) if c.get('resolution',{}).get('method')=='browser-visible'}
                for component in normalized['components']:
                    prior=resolved.get(component['id'])
                    if prior and prior['type']==component['type']:
                        additions=[block for block in previous['blocks'] if block.get('embeddedSource',{}).get('hostComponentId')==component['id']]
                        component.update(resolved='true',resolution=prior['resolution'],fragmentBlockOrder=[block['id'] for block in additions])
                        present={block['id'] for block in normalized['blocks']};normalized['blocks'].extend(block for block in additions if block['id'] not in present)
                normalized.setdefault('original',{})['browserCaptures']=previous['original']['browserCaptures']
                unread=normalized['source']['coverage'].setdefault('unread',{})
                for kind in ('calendar_event','iframe'):
                    if not any(c['type']==kind and c.get('resolved')!='true' for c in normalized['components']):unread.pop(kind,None)
            acquire_components(normalized,source,lambda args:call(args,cwd))
            from synced_native import acquire as acquire_synced
            if acquire_synced(normalized,policy,lambda args:call(args,cwd),identity_context=identity_context):
                from supplement_source import enrich
                normalized['media']=list({media['id']:media for media in previous.get('media',[])+normalized.get('media',[])}.values())
                normalized=enrich(normalized['source'],normalized,str(cwd),parts=parts,reuse_comments=True,defer_attachments=True)['normalized']
            from supplement_source import acquire_files
            acquire_files(normalized,str(cwd),parts)
            from native_docx import refresh_layout
            refresh_layout(normalized)
            coverage=normalized['source'].setdefault('coverage',{})
            coverage['blocks']=len(normalized['blocks'])
            coverage['completeWithinScope']=coverage_complete(coverage,refresh=True)
            coverage['complete']=coverage['completeWithinScope'] and not bool(coverage.get('exclusions') or coverage.get('linkedVideoAttachments'))
            for media in normalized.get('media',[])+normalized.get('attachments',[]):
                name=media.get('asset')
                if not name or name in assets or name in reused_assets:continue
                if pathlib.Path(name).name != name:raise RuntimeError('文档附件文件名不在本次归档范围')
                if not (cwd/'raw'/'assets'/name).exists():continue
                path=resource_path('raw/assets/'+name,cwd)
                if item.get('assetStagingRoot'):
                    target=pathlib.Path(item['assetStagingRoot'])/name
                    shutil.copyfile(path,target);target.chmod(0o400)
                    assets[name]={'staged':True,'size':path.stat().st_size}
                else:assets[name]=path.read_bytes()
        elif kind=='chat':
            captured_through=min(parse_time(item['range']['to']),datetime.datetime.now(datetime.timezone.utc))
            window={'start':item['range']['from'],'end':captured_through.isoformat()}
            thread_ids=item.get('repairThreadIds',[])
            if not isinstance(thread_ids,list) or any(not isinstance(key,str) or not re.fullmatch(r'om[t]?_[a-zA-Z0-9_-]+',key) for key in thread_ids):
                raise RuntimeError('待补群聊话题标识无效')
            known = item.get('knownMessages',[])
            if not isinstance(known,list) or any(not isinstance(row,dict) or not re.fullmatch(r'om_[A-Za-z0-9_-]+',str(row.get('id','')))
                    or not isinstance(row.get('createdAt'),str) for row in known):
                raise RuntimeError('群聊待核记录无效')
            message_target=item.get('targetMessage')
            if message_target and (not isinstance(message_target,dict) or message_target not in known or not inside_target(message_target,window)):
                raise RuntimeError('单条补核目标与已知群消息或时段不符')
            if parts & {'messages','attachments'}:
                normalized,assets=chat(source,window,cwd,parts=parts,staging_root=item.get('assetStagingRoot'),thread_ids=thread_ids,known_messages=known,**({'target_message':message_target} if message_target else {}))
                if 'messages' not in parts:
                    normalized['blocks']=[]
                    normalized['original']={'window':window}
                    normalized['source']['coverage'].update(messages=0,messagesRequested=False)
            else:
                normalized={'source':{'title':source['title'],'coverage':{'complete':True,'messagesRequested':False}},
                            'blocks':[],'media':[],'attachments':[],'comments':[],'components':[],'people':[],'original':{}}
                assets={}
            normalized['source']['coverage']['actualWindow']={'from':window['start'],'to':window['end']}
            if captured_through<parse_time(item['range']['to']):normalized['source']['coverage'].update(complete=False,futureWindowPending=True)
            for block in normalized['blocks']:block['createdAt']=iso(block['createdAt'])
            if 'members' in parts and not message_target:
                try:
                    members=call(['im','+chat-members-list','--chat-id',source['chatId'],'--page-all','--page-limit','0'],cwd)
                    normalized['memberSnapshot']={'capturedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),**members}
                    normalized['source']['coverage']['membersComplete']=members.get('has_more') is False and not members.get('truncations')
                    if not normalized['source']['coverage']['membersComplete']:normalized['source']['coverage']['complete']=False
                except Exception as error:normalized['source']['coverage'].update(complete=False,membersComplete=False,memberError=str(error)[:400])
            if not message_target:
                try:
                    info=call(['im','chats','get','--params',json.dumps({'chat_id':source['chatId']})],cwd)
                    if info.get('chat_id') == source['chatId'] and info.get('tenant_key'):
                        normalized['source']['chatEvidence']={'chat_id':info['chat_id'],'tenant_key':info['tenant_key']}
                    normalized['source']['title']=info.get('name') or source['title'];normalized['groupInfo']={key:info[key] for key in ('name','description','user_count','bot_count') if key in info}
                except Exception:pass
        elif kind=='meeting':normalized,assets=meeting(source,policy,cwd,staging_root=item.get('assetStagingRoot'),previous=item.get('previousSnapshot') or item.get('repairSnapshot'),identity=identity_context,targeted=item.get('targetedUpdate') is True)
        else:raise RuntimeError('人工材料通过原始输入导入，不发起外部采集')
        if not policy.get('exclude') and not normalized['source']['coverage'].get('scopeReviewRequired'):
            annotate_dictionary(normalized,item.get('previousSnapshot') or item.get('repairSnapshot'),dictionary_reader(cwd))
        if identity_context:
            if context(source.get('tenant') or default_tenant())!=identity_context:raise RuntimeError('采集期间账号标识范围已变化，请重试')
            if not reuse_document:
                normalized['source']['identityContext']=identity_context;normalized['source'].pop('identityContextStatus',None)
        elif item.get('captureIdentityContext') and not reuse_document:
            normalized['source']['identityContextStatus']='namespace_not_exposed_by_cli'
        if policy.get('exclude'):normalized['source']['coverage'].update(complete=False,scopeReviewRequired=True,scopeReviewReason='排除项需经资料相关性核对，尚未自动应用')
        encoded=[]
        for name,content in assets.items():
            if isinstance(content,dict):encoded.append({'name':name,**content})
            elif item.get('assetStagingRoot'):
                target=pathlib.Path(item['assetStagingRoot'])/name;target.write_bytes(content);target.chmod(0o400);encoded.append({'name':name,'staged':True,'size':len(content)})
            else:encoded.append({'name':name,'base64':base64.b64encode(content).decode()})
        result={'identity':source['identity'],'normalized':normalized,'capturedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'assets':encoded}
        if kind=='chat' and not message_target:result['coverageWindow']={**item['range'],'actualTo':window['end'],'actualComplete':normalized['source']['coverage'].get('paginationComplete') is True,
            'complete':normalized['source']['coverage'].get('paginationComplete') is True and captured_through==parse_time(item['range']['to']),
            'evidence':('平台分页结束并逐条核对消息发生时间，实际检查至 '+window['end']) if normalized['source']['coverage'].get('paginationComplete') else '分页未完整，保留已获取消息'}
        return result

if __name__=='__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:print(json.dumps({'ok':True,'result':collect(json.load(sys.stdin))},ensure_ascii=False))
    except SystemExit:raise
    except Exception as error:print(json.dumps({'ok':False,'error':str(error)[:1000]},ensure_ascii=False));sys.exit(1)
