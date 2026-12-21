// Pure C3 §6 long-video player state machine & -2s pre-roll jump logic.
// Zero Node-only imports so it can run identically in browser and Node unit tests.

export const PREROLL_MS=2000

export function computePrerollTargetSec(startMs,durationSec=null){
 if(!Number.isFinite(startMs)||startMs<0)throw Error('invalid start_ms')
 const actualStartSec=startMs/1000
 const rawTargetSec=Math.max(0,startMs-PREROLL_MS)/1000
 const targetSec=Number.isFinite(durationSec)&&durationSec>0
  ?Math.min(rawTargetSec,durationSec)
  :rawTargetSec
 return {
  targetSec,
  actualStartSec,
  prerollSec:Math.max(0,actualStartSec-targetSec),
 }
}

export function findActiveUtterance(utterances,currentMs){
 if(!Array.isArray(utterances)||!Number.isFinite(currentMs)||currentMs<0)return null
 for(let i=utterances.length-1;i>=0;i--){
  const u=utterances[i]
  if(Number.isFinite(u?.start_ms)&&Number.isFinite(u?.end_ms)&&u.start_ms<=currentMs&&currentMs<u.end_ms){
   return u
  }
 }
 return null
}

export function isTimeSeekable(seekableRanges,targetSec){
 if(!Array.isArray(seekableRanges)||!seekableRanges.length)return true
 return seekableRanges.some(([s,e])=>Number.isFinite(s)&&Number.isFinite(e)&&targetSec>=s-0.05&&targetSec<=e+0.05)
}

export function createPlayerController(){
 let state='reading' // 'reading' | 'seeking' | 'playing' | 'paused' | 'returning'
 let seekSeq=0
 let savedReturn=null
 let pendingSeek=null
 let autoFollow=true
 let needsManualPlay=false
 let errorMessage=null
 let activeBlockId=null

 return {
  getState(){
   return {
    state,
    seekSeq,
    savedReturn:savedReturn?{...savedReturn}:null,
    pendingSeek:pendingSeek?{...pendingSeek}:null,
    autoFollow,
    needsManualPlay,
    errorMessage,
    activeBlockId,
   }
  },

  requestSeek({start_ms,end_ms=null,revision_id='',block_id='',snapshot=null}){
   const {targetSec,actualStartSec,prerollSec}=computePrerollTargetSec(start_ms)
   seekSeq+=1
   if(!savedReturn){
    savedReturn={
     revision_id:snapshot?.revision_id??revision_id,
     block_id:snapshot?.block_id??block_id,
     offset:Number.isFinite(snapshot?.offset)?snapshot.offset:0,
     scrollY:Number.isFinite(snapshot?.scrollY)?snapshot.scrollY:0,
     selection:snapshot?.selection??null,
     focus:snapshot?.focus??null,
     tab:snapshot?.tab??null,
     prevPlayState:snapshot?.prevPlayState||(state==='playing'?'playing':'paused'),
    }
   }
   state='seeking'
   autoFollow=true
   needsManualPlay=false
   errorMessage=null
   pendingSeek={
    seq:seekSeq,
    start_ms,
    end_ms,
    revision_id,
    block_id,
    targetSec,
    actualStartSec,
    prerollSec,
   }
   return {...pendingSeek}
  },

  onMetadataReady({seq,durationSec,seekableRanges=[],permitted=true}){
   if(!pendingSeek||seq!==seekSeq)return {ignored:true}
   if(!permitted){
    errorMessage='媒体访问受限（403），已保留专栏与全稿及当前阅读位置。'
    state='reading'
    return {ok:false,error:errorMessage}
   }
   if(!Number.isFinite(durationSec)||durationSec<=0){
    errorMessage='媒体元数据异常或文件损坏，已保留专栏与全稿及当前阅读位置。'
    state='reading'
    return {ok:false,error:errorMessage}
   }
   const calc=computePrerollTargetSec(pendingSeek.start_ms,durationSec)
   if(!isTimeSeekable(seekableRanges,calc.targetSec)){
    errorMessage='目标时间点暂不可拖动，请稍后重试；已保留当前阅读位置。'
    state='paused'
    return {ok:false,error:errorMessage}
   }
   pendingSeek={...pendingSeek,...calc}
   return {ok:true,...calc}
  },

  onSeeked({seq,autoplayAllowed=true}){
   if(!pendingSeek||seq!==seekSeq)return {ignored:true}
   if(autoplayAllowed){
    state='playing'
    needsManualPlay=false
   }else{
    state='paused'
    needsManualPlay=true
   }
   return {state,needsManualPlay}
  },

  onTimeUpdate(currentMs,utterances,{stopAtEnd=false}={}){
   const active=findActiveUtterance(utterances,currentMs)
   activeBlockId=active?.block_id??null
   if(stopAtEnd&&pendingSeek?.end_ms!=null&&currentMs>=pendingSeek.end_ms&&state==='playing'){
    state='paused'
   }
   return {
    active,
    activeBlockId,
    shouldAutoScroll:autoFollow&&state==='playing'&&Boolean(active),
    state,
   }
  },

  onUserScroll(){
   autoFollow=false
   return {autoFollow}
  },

  onPause(){
   if(state==='playing')state='paused'
   return {state}
  },

  onPlay(){
   if(state==='paused'||state==='seeking'){
    state='playing'
    needsManualPlay=false
   }
   return {state,needsManualPlay}
  },

  onMediaError(code='network'){
   seekSeq+=1
   pendingSeek=null
   needsManualPlay=false
   state='reading'
   errorMessage=code===403
    ?'无权访问媒体原件（403），已保留原稿与阅读状态。'
    :'媒体暂不可播放（断网或文件损坏），已保留原稿与阅读状态。'
   return {state,errorMessage,preservedReturn:savedReturn?{...savedReturn}:null}
  },

  returnToOrigin(){
   seekSeq+=1
   state='returning'
   const restore=savedReturn?{...savedReturn}:null
   savedReturn=null
   pendingSeek=null
   needsManualPlay=false
   errorMessage=null
   state='reading'
   return {
    state,
    restore,
    prevPlayState:restore?.prevPlayState||'paused',
   }
  },
 }
}
