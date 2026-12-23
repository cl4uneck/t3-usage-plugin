import {build} from 'esbuild'
import {mkdir,copyFile,writeFile,readFile} from 'node:fs/promises'

await mkdir('dist',{recursive:true})
await mkdir('build/extension/dist',{recursive:true})
const cssSource=(await readFile('src/styles.css','utf8')).replaceAll('\r\n','\n')
await writeFile('dist/styles.css',cssSource)
const config={bundle:true,format:'iife',target:'chrome120',minify:true,legalComments:'none',define:{'process.env.NODE_ENV':'"production"'}}
const license=async path=>(await readFile('node_modules/'+path,'utf8')).replaceAll('*/','* /')
const icons=await license('lucide-react/LICENSE')
await build({...config,entryPoints:['src/extension.jsx'],outfile:'dist/web.js',
  banner:{js:'/* '+icons+' */'},
  plugins:[{name:'t3-react',setup(b){
    b.onResolve({filter:/^react$/},()=>({path:'react',namespace:'t3'}))
    b.onLoad({filter:/.*/,namespace:'t3'},()=>({contents:'module.exports=host.React;'}))
  }}]})
await Promise.all(['plugin.json','dist/web.js','dist/styles.css'].map(path=>copyFile(path,'build/extension/'+path)))
const preview=await build({...config,entryPoints:['src/preview.jsx'],write:false})
const fonts=await Promise.all(['latin','cyrillic'].map(async lang=>{
  const font=await readFile('node_modules/@fontsource-variable/inter/files/inter-'+lang+'-wght-normal.woff2')
  return '@font-face{font-family:Inter; font-weight:100 900;src:url(data:font/woff2;base64,'+font.toString('base64')+') format("woff2");unicode-range:'+(lang==='latin'?'U+0000-024F,U+2000-206F':'U+0400-052F')+'}'
}))
const css=cssSource.replace(/^\.tm-overlay .*$/gm,'')
const notices=await Promise.all(['react/LICENSE','react-dom/LICENSE','scheduler/LICENSE','@fontsource-variable/inter/LICENSE'].map(license))
const js=preview.outputFiles[0].text.replace(/<\/script/gi,'<\\/script')
await writeFile('build/demo.html',`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>T3 Usage Monitor</title><style>body{margin:0}#monitor{max-width:660px;margin:auto}${fonts.join('')}${css}</style></head><body><div id="monitor" class="t3-monitor"></div><script>/* ${[icons,...notices].join('\n')} */\n${js}</script></body></html>`)
