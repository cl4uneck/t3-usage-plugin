import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const compiled = await build({entryPoints:['src/popout.jsx'],bundle:true,platform:'node',format:'esm',write:false})
const {detectPopoutSupport,clampWindowBounds,openPopoutWindow} = await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].text).toString('base64'))

function fixture() {
  const head = [], body = [], properties = {}
  const doc = {title:'',head:{appendChild:node=>head.push(node)},body:{appendChild:node=>body.push(node)},
    documentElement:{style:{setProperty:(key,value)=>{properties[key]=value}}},
    createElement:tag=>({tag,remove(){this.removed=true}})}
  const child = {document:doc,close(){this.closed=true}}
  const computed = Object.assign(['--foreground'],{getPropertyValue:()=> '#fff'})
  const parent = {document:{documentElement:{},querySelector:()=>null,styleSheets:[{cssRules:[{cssText:'.t3-monitor { color: red; }'}]}]},
    getComputedStyle:()=>computed,open(...args){this.args=args;return child}}
  return {parent,child,head,body,properties}
}

test('detects PiP, popup and unsupported environments without opening',()=>{
  assert.equal(detectPopoutSupport({documentPictureInPicture:{requestWindow(){}}}).mode,'document-pip')
  assert.equal(detectPopoutSupport({open(){throw Error('must not open')}}).mode,'window-open')
  assert.deepEqual(detectPopoutSupport({}),{supported:false,mode:'none',reason:'UNSUPPORTED'})
})

test('clamps a disconnected display into the primary visible area',()=>{
  const screens = [{x:0,y:0,width:1920,height:1080,primary:true}]
  assert.deepEqual(clampWindowBounds({x:-2000,y:-800,width:650,height:600},screens),{x:0,y:0,width:650,height:600})
  assert.deepEqual(clampWindowBounds({x:4000,y:3000,width:3000,height:2000},screens),{x:0,y:0,width:1920,height:1080})
})

test('opens a popup with monitor styles and theme variables, then cleans up',async()=>{
  const {parent,child,head,body,properties} = fixture()
  const result = await openPopoutWindow({win:parent,bounds:{x:20,y:30,width:500,height:400}})
  assert.equal(result.ok,true)
  assert.equal(result.mode,'window-open')
  assert.equal(result.container,body[0])
  assert.match(head[0].textContent,/\.t3-monitor/)
  assert.equal(properties['--foreground'],'#fff')
  assert.equal(child.document.title,'T3 Usage Monitor')
  assert.equal(Object.hasOwn(child,'host'),false)
  assert.match(parent.args[2],/noopener=no/)
  result.close()
  result.close()
  assert.equal(body[0].removed,true)
  assert.equal(child.closed,true)
})

test('reports blocked and unsupported windows',async()=>{
  assert.deepEqual(await openPopoutWindow({win:{open:()=>null}}),{ok:false,reason:'POPOUT_BLOCKED',fallbackToWin03:true})
  assert.deepEqual(await openPopoutWindow({win:{}}),{ok:false,reason:'UNSUPPORTED',fallbackToWin03:true})
  assert.deepEqual(await openPopoutWindow({win:{documentPictureInPicture:{requestWindow:async()=>{throw Error('blocked')}}}}),{ok:false,reason:'POPOUT_BLOCKED',fallbackToWin03:true})
})

test('standalone pop-out adapts its grid to the viewport and never puts a credential in a URL', async () => {
  const {renderServicePopoutHtml} = await import('../daemon/popout-view.js')
  const html = renderServicePopoutHtml()
  assert.match(html, /repeat\(auto-fit,minmax\(min\(100%,19rem\),1fr\)\)/)
  assert.match(html, /\/popout\/session/)
  assert.match(html, /Stale measurements/)
  assert.doesNotMatch(html, /\?token=|window\.opener|localStorage|sessionStorage/)
  const screens = [{x:0,y:0,width:1920,height:1080,primary:true},{x:-1280,y:0,width:1280,height:1024}]
  const bounds = {x:-1200,y:40,width:500,height:400}
  assert.deepEqual(clampWindowBounds(bounds,screens), bounds)
})
