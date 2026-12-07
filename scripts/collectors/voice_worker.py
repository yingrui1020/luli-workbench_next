"""Local speaker embeddings. Audio stays local; no names or text are sent to a model API."""
import hashlib,json,math,pathlib,subprocess,sys
import numpy as np
import sherpa_onnx

RATE=16000
def media_info(path):
    data=json.loads(subprocess.run(['ffprobe','-v','error','-show_entries','format=duration:stream=codec_type,channels,sample_rate,start_time','-of','json',str(path)],check=True,capture_output=True,text=True,timeout=30).stdout)
    duration=float(data.get('format',{}).get('duration',0))
    if not 0<duration<=86400 or not any(stream.get('codec_type')=='audio' for stream in data.get('streams',[])):raise ValueError('录制没有可用音轨，或时长超过 24 小时')
    return {'durationMs':round(duration*1000),'streams':data.get('streams',[])}
def audio(path,start=0,end=None):
    if not math.isfinite(start) or start<0 or end is not None and (not math.isfinite(end) or end<=start):raise ValueError('录音起止位置无效')
    command=['ffmpeg','-v','error','-ss',str(start),'-i',str(path)]
    if end is not None:command+=['-t',str(end-start)]
    command+=['-vn','-ac','1','-ar',str(RATE),'-f','f32le','pipe:1']
    raw=subprocess.run(command,check=True,capture_output=True,timeout=180).stdout
    return np.frombuffer(raw,dtype='<f4').copy()
def quality(samples):
    if len(samples)<RATE:return {'usable':False,'reason':'录音不足 1 秒'}
    if not np.isfinite(samples).all():return {'usable':False,'reason':'音轨含有无效数值'}
    rms=float(np.sqrt(np.mean(samples*samples)));clip=float(np.mean(np.abs(samples)>=.999))
    frames=samples[:len(samples)//320*320].reshape(-1,320);energy=np.sqrt(np.mean(frames*frames,axis=1))
    speech=float(np.mean(energy>max(.004,rms*.18)));duration=len(samples)/RATE
    return {'usable':duration>=3 and rms>=.003 and clip<.03 and speech>=.35,'durationSeconds':round(duration,3),'rmsDb':round(20*math.log10(max(rms,1e-9)),2),'activeRatio':round(speech,4),'clippingRatio':round(clip,6)}
class Engine:
    def __init__(self,config):
        model=pathlib.Path(config['modelPath']);digest=hashlib.sha256()
        with model.open('rb') as stream:
            for chunk in iter(lambda:stream.read(1024*1024),b''):digest.update(chunk)
        if digest.hexdigest()!=config['modelSha256']:raise ValueError('声纹模型文件校验不匹配')
        self.extractor=sherpa_onnx.SpeakerEmbeddingExtractor(sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(model),num_threads=2,provider='cpu'))
        self.model=digest.hexdigest()
    def embed(self,samples):
        q=quality(samples)
        if not q['usable']:return None,q
        stream=self.extractor.create_stream();stream.accept_waveform(sample_rate=RATE,waveform=np.ascontiguousarray(samples));stream.input_finished()
        vector=np.asarray(self.extractor.compute(stream),dtype=np.float32);norm=np.linalg.norm(vector)
        if not np.isfinite(vector).all() or norm<1e-8:raise ValueError('模型没有返回有效声纹特征')
        return vector/norm,q
    def file(self,path,start,end):
        info=media_info(path)
        if end*1000>info['durationMs']+100:raise ValueError('片段超出原始音轨')
        samples=audio(path,start,end);vector,q=self.embed(samples)
        q['consistency']=None
        if len(samples)>=6*RATE and vector is not None:
            midpoint=len(samples)//2;first,_=self.embed(samples[:midpoint]);second,_=self.embed(samples[midpoint:])
            if first is not None and second is not None:q['consistency']=round(float(first@second),5)
        return vector,q

def scan(engine,request):
    registration=request['registration'];enrolled,q=engine.file(registration['path'],registration.get('startMs',0)/1000,registration['endMs']/1000)
    if enrolled is None:raise ValueError('注册片段音质不足')
    results=[]
    for recording in request['recordings']:
        try:info=media_info(recording['path']);samples=audio(recording['path']) if info['durationMs']<=1800000 else None
        except Exception as error:
            results.append({'sourceId':recording['sourceId'],'error':str(error)[:300]});continue
        candidates=[]
        turns=recording.get('turns') or [{'startMs':start,'endMs':min(start+12000,info['durationMs'])} for start in range(0,info['durationMs'],8000)]
        if len(turns)>2000:
            results.append({'sourceId':recording['sourceId'],'error':'录音片段超过单次 2000 项处理范围，请分批处理'});continue
        for turn in turns:
            start=turn.get('startMs');end=turn.get('endMs')
            if start is None or end is None or end-start<6000:continue
            end=min(end,start+16000,info['durationMs'])
            if end-start<6000:continue
            segment=samples[round(start*RATE/1000):round(end*RATE/1000)] if samples is not None else audio(recording['path'],start/1000,end/1000)
            vector,quality_info=engine.embed(segment)
            if vector is None:continue
            score=float(enrolled@vector)
            candidates.append({'startMs':start,'endMs':end,'score':round(score,5),'blockId':turn.get('id'),'label':turn.get('speakerId') or turn.get('speaker'),'quality':quality_info})
        candidates.sort(key=lambda item:item['score'],reverse=True)
        results.append({'sourceId':recording['sourceId'],'snapshotId':recording['snapshotId'],'title':recording['title'],'asset':recording['asset'],'segments':len(candidates),'top':candidates[:5]})
        print(json.dumps({'event':'recording_scanned','sourceId':recording['sourceId'],'segments':len(candidates),'bestScore':candidates[0]['score'] if candidates else None}),file=sys.stderr,flush=True)
    return {'modelSha256':engine.model,'registrationQuality':q,'recordings':results,'status':'partial' if any(item.get('error') for item in results) else 'completed'}

def main(request):
    engine=Engine(request['config'])
    if request['action']=='embed':
        items=[]
        for item in request['clips']:
            try:
                vector,q=engine.file(item['path'],item['startMs']/1000,item['endMs']/1000)
                items.append({'key':item.get('key'),'vector':vector.tolist() if vector is not None else None,'quality':q})
            except Exception as error:items.append({'key':item.get('key'),'vector':None,'quality':{'usable':False},'error':str(error)[:300]})
        return {'modelSha256':engine.model,'items':items}
    if request['action']=='scan':return scan(engine,request)
    raise ValueError('不支持的声纹处理动作')
if __name__=='__main__':
    try:print(json.dumps({'ok':True,'result':main(json.load(sys.stdin))},ensure_ascii=False,allow_nan=False))
    except Exception as error:print(json.dumps({'ok':False,'error':str(error)[:600]},ensure_ascii=False));sys.exit(1)
