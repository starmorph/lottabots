declare module '@novnc/novnc' {
 export default class RFB extends EventTarget {
  constructor(target:HTMLElement,url:string,options?:{wsProtocols?:string[]})
  scaleViewport:boolean
  resizeSession:boolean
  viewOnly:boolean
  focusOnClick:boolean
  qualityLevel:number
  compressionLevel:number
  background:string
  focus():void
  disconnect():void
 }
}
