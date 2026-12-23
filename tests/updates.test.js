import test from 'node:test'
import assert from 'node:assert/strict'
import {compareVersions,selectLatestRelease,shouldCheckUpdates,isUpdateDismissed,checkForUpdates,RELEASES_URL} from '../src/updates.js'

const now=Date.UTC(2026,11,16,12)
const release=(tag_name,extra={})=>({tag_name,...extra})
test('versions compare valid releases and reject invalid versions',()=>{
  assert.equal(compareVersions('1.0.0','v1.0.0'),0)
  assert.equal(compareVersions('1.0.0','1.0.1'),-1)
  assert.equal(compareVersions('v2.0.0','1.9.9'),1)
  const versions=['1.0.0-alpha.1','1.0.0-beta.1','1.0.0-rc.1','1.0.0']
  for(let i=0;i<versions.length-1;i++) assert.equal(compareVersions(versions[i],versions[i+1]),-1)
  for(const invalid of ['01.0.0','1.0','1.0.0-rc.0','1.0.0-beta.01','bad',null]) {
    assert.equal(compareVersions(invalid,'1.0.0'),null)
    assert.equal(compareVersions('1.0.0',invalid),null)
  }
})
test('release selection respects preview defaults, drafts, validity and current version',()=>{
  const releases=[release('v0.1.9'),release('v0.2.0'),release('bad'),release('v9.0.0',{draft:true}),release('v0.3.0-alpha.1',{prerelease:true})]
  assert.equal(selectLatestRelease(releases,'0.2.0',undefined,now).version,'0.3.0-alpha.1')
  assert.equal(selectLatestRelease([...releases,release('v0.3.0')],'0.2.0',undefined,now).version,'0.3.0')
  assert.equal(selectLatestRelease(releases.slice(0,4),'0.2.0',undefined,now),null)
  const stable=[release('v1.1.0-rc.1',{prerelease:true}),release('v1.1.0')]
  assert.equal(selectLatestRelease(stable,'1.0.0',undefined,now).version,'1.1.0')
  assert.equal(selectLatestRelease(stable.slice(0,1),'1.0.0',undefined,now),null)
  assert.equal(selectLatestRelease(stable.slice(0,1),'1.0.0',true,now).version,'1.1.0-rc.1')
})
test('update check interval and dismissals',()=>{
  const interval=12*60*60*1000
  for(const cache of [null,{}, {checkedAt:NaN},{checkedAt:now-interval},{checkedAt:now-interval-1}]) assert.equal(shouldCheckUpdates(cache,now),true)
  assert.equal(shouldCheckUpdates({checkedAt:now-interval+1},now),false)
  assert.equal(isUpdateDismissed(null,'1.0.0'),true)
  assert.equal(isUpdateDismissed({version:'1.1.0'},'1.1.0'),true)
  assert.equal(isUpdateDismissed({version:'1.2.0'},'1.1.0'),false)
})
test('successful check performs only an unauthenticated read-only request',async()=>{
  const calls=[]
  const result=await checkForUpdates({currentVersion:'0.2.0',now,fetchImpl:async (...args)=>{
    calls.push(args)
    return {ok:true,json:async()=>[release('v0.3.0')]}
  }})
  assert.deepEqual(result,{status:'ok',checkedAt:now,latest:{version:'0.3.0',tag:'v0.3.0',prerelease:true,checkedAt:now}})
  assert.equal(calls.length,1)
  const [url,options]=calls[0]
  assert.equal(url,RELEASES_URL)
  assert.equal(options.method,'GET')
  assert.equal(options.credentials,'omit')
  assert.deepEqual(Object.keys(options.headers ?? {}).map(x=>x.toLowerCase()),['accept'])
  assert.equal(options.body,undefined)
})
test('a delayed failure keeps its original check time after a newer success',async()=>{
  const delayed=Promise.withResolvers()
  const first=checkForUpdates({currentVersion:'0.2.0',now,fetchImpl:()=>delayed.promise})
  const second=await checkForUpdates({currentVersion:'0.2.0',now:now+1000,
    fetchImpl:async()=>({ok:true,json:async()=>[release('v0.3.0')]})})
  delayed.reject(new Error('late failure'))
  const late=await first
  assert.deepEqual(late,{status:'error',checkedAt:now,latest:null})
  assert.equal(second.latest.version,'0.3.0')
  assert.equal(second.checkedAt,now+1000)
  assert.equal(shouldCheckUpdates(second,late.checkedAt),false)
})
test('update check silently returns an error for network, HTTP, JSON and missing fetch failures',async()=>{
  const error={status:'error',checkedAt:now,latest:null}
  const mocks=[async()=>{throw new Error('offline')}, ...[429,403,500].map(status=>async()=>({ok:false,status})),
    async()=>({ok:true,json:async()=>{throw new SyntaxError('bad json')}}),async()=>({ok:true,json:async()=>({})}),null]
  for(const fetchImpl of mocks) assert.deepEqual(await checkForUpdates({currentVersion:'0.2.0',now,fetchImpl}),error)
})
