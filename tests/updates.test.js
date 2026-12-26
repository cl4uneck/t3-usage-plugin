import test from 'node:test'
import assert from 'node:assert/strict'
import {compareT3Versions,compareVersions,selectLatestRelease,shouldCheckUpdates,isUpdateDismissed,checkForUpdates,RELEASES_URL} from '../src/updates.js'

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
  for(const tag of ['vv2.3.4',' 2.3.4', ['v2.3.4'], '2.3.4-nightly.20261227.0100'])
    assert.equal(selectLatestRelease([release(tag)],'0.2.0',true,now),null)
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

test('T3 nightlies sort by date and build but are never monitor releases',()=>{
  const versions=['0.1.17','0.1.18-nightly.20261220.2359','v0.1.18-nightly.20261221.0001',
    '0.1.18-nightly.20261221.0010','v0.1.18-nightly.20261226.9999','v0.1.18-nightly.20261226.10000',
    'v0.1.18-nightly.20261227.9999','v0.1.18','0.1.19-nightly.20261222.0001']
  for(let i=1;i<versions.length;i++) {
    assert.equal(compareT3Versions(versions[i-1],versions[i]),-1)
    assert.equal(compareT3Versions(versions[i],versions[i-1]),1)
  }
  for(const invalid of [null,{},'','0.1.18-nightly.1234.1','v0.1.18-rc.1-nightly.20261221.1234'])
    assert.equal(compareT3Versions(invalid,'0.1.18'),null)
  assert.equal(compareVersions(versions[1],'0.1.17'),null)
  assert.equal(selectLatestRelease([release(versions[1])],'0.1.17',true),null)
})

test('T3 version mismatch is bidirectional and ignores equal or invalid versions',async()=>{
  const {buildSync}=await import('esbuild')
  const code=buildSync({entryPoints:['./src/host.jsx'],format:'esm',bundle:true,write:false,platform:'node'}).outputFiles[0].text
  const {isT3VersionMismatch}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))
  assert.deepEqual(isT3VersionMismatch('0.1.18','0.1.19'),{builtFor:'0.1.18',running:'0.1.19'})
  assert.deepEqual(isT3VersionMismatch('0.1.18','0.1.17'),{builtFor:'0.1.18',running:'0.1.17'})
  assert.deepEqual(isT3VersionMismatch(' v0.1.18 ','v0.1.17'),{builtFor:'0.1.18',running:'0.1.17'})
  assert.deepEqual(isT3VersionMismatch('0.1.18','0.1.18-nightly.20261227.0100'),{builtFor:'0.1.18',running:'0.1.18-nightly.20261227.0100'})
  assert.equal(isT3VersionMismatch('0.1.18','0.1.18'),null)
  assert.equal(isT3VersionMismatch('0.1.18','v0.1.18'),null)
  for(const invalid of [null,undefined,'',42,{},'invalid','0.1','0.1.18-nightly.1234.1']) {
    assert.equal(isT3VersionMismatch('0.1.18',invalid),null)
    assert.equal(isT3VersionMismatch(invalid,'0.1.18'),null)
  }
})