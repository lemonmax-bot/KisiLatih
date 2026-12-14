const el=id=>document.getElementById(id)
const nav=name=>document.querySelector('[data-nav="'+name+'"]')
const themeKey='kisilatih.v10.theme'
let span=7, chartData=[]
function menu(open){
  el('rail').classList.toggle('expanded',open)
  el('more-nav').setAttribute('aria-expanded',String(open))
}
function notice(open){
  el('vnotice').hidden=!open
  el('vinfo').setAttribute('aria-expanded',String(open))
}
export function changePage(name){
  menu(false);notice(false)
  document.body.dataset.screen=name
  el('vpage').textContent=nav(name)?.textContent.trim().replace(/\s+\d+$/,'')||'Latihan'
  document.querySelectorAll('.nav-tab').forEach(b=>b.setAttribute('aria-current',b.dataset.nav===name?'page':'false'))
  window.scrollTo(0,0)
}
export function bindDesign(){
  try{document.body.classList.toggle('night',localStorage.getItem(themeKey)==='dark')}catch{}
  el('vtheme').onclick=()=>{
    const dark=document.body.classList.toggle('night')
    try{localStorage.setItem(themeKey,dark?'dark':'light')}catch{}
  }
  el('more-nav').onclick=()=>menu(!el('rail').classList.contains('expanded'))
  el('vinfo').onclick=()=>notice(el('vnotice').hidden)
  el('vstats').onclick=()=>nav('analytics').click()
  el('vperiod').onclick=()=>{span=span===7?30:7;chart()}
  document.addEventListener('keydown',e=>{if(e.key==='Escape'){menu(false);notice(false)}})
  const zoom=el('vzoom')
  zoom.querySelector('button').onclick=()=>zoom.close()
  for(const id of ['q-stem-svg-wrapper','cat-q-svg-wrapper']){
    const wrap=el(id)
    wrap.setAttribute('role','button');wrap.tabIndex=0;wrap.setAttribute('aria-label','Perbesar gambar soal')
    wrap.onclick=()=>{
      const pic=wrap.querySelector('svg,img')
      if(!pic)return
      zoom.querySelector('div').replaceChildren(pic.cloneNode(true));zoom.showModal()
    }
    wrap.onkeydown=e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();wrap.click()}}
  }
  el('vbank').parentNode.append(el('vbank'))
}
const day=d=>new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime()
export function summarize(attempts,today=new Date()){
  const freq=new Map()
  let seconds=0,correct=0,scored=0
  for(const a of attempts){
    if(!Number.isFinite(a.at))continue
    const t=day(new Date(a.at))
    freq.set(t,(freq.get(t)||0)+1)
    if(t===day(today))seconds+=Math.max(0,Number(a.seconds)||0)
    if(['TWK','TIU'].includes(a.category)){scored++;if(a.correct)correct++}
  }
  const ago=i=>new Date(today.getFullYear(),today.getMonth(),today.getDate()-i)
  let offset=freq.has(day(today))?0:1,streak=0
  while(freq.has(day(ago(offset+streak))))streak++
  const days=Array.from({length:30},(_,i)=>({label:ago(29-i).toLocaleDateString('id-ID',{weekday:'short'}),value:freq.get(day(ago(29-i)))||0}))
  return {days,streak,seconds,accuracy:scored?Math.round(100*correct/scored)+'%':'—',count:days[29].value}
}
function chart(){
  const group=span===7?chartData.slice(-7):Array.from({length:6},(_,i)=>({label:(i*5+1)+'–'+(i*5+5),value:chartData.slice(i*5,i*5+5).reduce((n,x)=>n+x.value,0)}))
  const max=Math.max(1,...group.map(x=>x.value))
  el('vperiod').textContent=span+' hari ▾'
  el('vchart').innerHTML=group.map(x=>'<div style="height:'+Math.max(2,x.value/max*82)+'%"><b>'+x.value+'</b><small>'+x.label+'</small></div>').join('')
  el('vchart').previousElementSibling.textContent=span===7?'Jawaban tercatat setiap hari':'Kelompok 5 hari · hari ke-30 adalah hari ini'
}
function meter(v,col='#2863ed'){return '<div class="vmeter"><i style="background:'+col+';width:'+Math.min(100,Math.max(0,Number(v)||0))+'%"></i></div>'}
export function dashboard(a,bank,test){
  const {days,count,accuracy,streak,seconds}=summarize(a.daily_activity)
  chartData=days;chart()
  el('vgoal').textContent=(test?'Mode uji teknis · ':'')+(count<30?'Tinggal '+(30-count)+' soal untuk mencapai target hari ini.':'Target harian tercapai. Tinjau jawabanmu sebelum lanjut.')
  el('vmetrics').innerHTML=['Target harian','Hari beruntun','Akurasi TWK & TIU','Waktu jawab hari ini'].map((label,i)=>'<div class="vbox"><p>'+label+'</p><strong>'+[count,streak,accuracy,Math.floor(seconds/60)][i]+'</strong> '+['/ 30 soal','hari','','menit'][i]+(i?'':meter(count/30*100))+'</div>').join('')
  el('vmastery').innerHTML=['TWK','TIU','TKP'].map((c,i)=>{
    const stat=a.categories[c],v=stat?.sample_size?stat.mastery.percentage:null
    return '<div class="vrow"><b>'+c+'</b><b>'+(v==null?'—':Math.round(v)+'%')+'</b></div>'+meter(v,['#ea5372','#2965ed','#0ba984'][i])
  }).join('')
  const weak=Object.values(a.subcategories||{}).filter(s=>s.sample_size>=3&&s.mastery.percentage<80&&bank.filterQuestions({category:s.category,subcategory:s.subcategory,includeNonReleased:false,includeNonKisi:false}).length).sort((x,y)=>x.mastery.percentage-y.mastery.percentage)[0]
  const cube=!test&&!weak&&bank.filterQuestions({category:'TIU',includeNonReleased:false,includeNonKisi:true}).some(q=>q.subcategory==='figural-rotasi-kubus')
  el('vtopic').textContent=weak?weak.subcategory.replaceAll('-',' ').replace(/^./,x=>x.toUpperCase()):cube?'Rotasi kubus':'Latihan mandiri'
  el('vhint').textContent=weak?weak.category+' · '+Math.round(weak.mastery.percentage)+'% pada percobaan pertama. Ulangi materi ini dengan tempo SKD.':cube?'TIU tambahan · Latih kemampuan membayangkan perubahan posisi sisi kubus dalam 6 menit.':'Pilih materi dan durasi yang sesuai dengan targetmu.'
  el('vrecommend').onclick=()=>{
    const set=(id,v)=>{el(id).value=v}
    set('select-drill-source',cube?'additional_practice':'standard')
    set('select-drill-category',cube?'TIU':weak?.category||'')
    el('select-drill-source').dispatchEvent(new Event('change'))
    set('select-drill-subcategory',cube?'figural-rotasi-kubus':weak?.subcategory||'')
    set('select-drill-difficulty','')
    set('select-drill-count',cube?'5':'10')
    set('pace',cube?'custom':weak?'pace':'off')
    if(cube)set('minutes','6')
    el('btn-hero-start-drill').click()
  }
}
