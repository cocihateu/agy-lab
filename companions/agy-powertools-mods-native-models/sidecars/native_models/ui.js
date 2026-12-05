'use strict';
window.addEventListener('DOMContentLoaded', () => {
  const $ = id => document.getElementById(id);
  const selected = new Set();
  let discovered = [];
  let sources = [];
  let sourceId = '';
  let busy = false;
  const token = new URLSearchParams(location.search).get('token') || '';
  async function api(method, route, data) {
    if (window.nativeModelsApi) return window.nativeModelsApi.request(method, route, data);
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-sidecar-token'] = token;
    const response = await fetch(route, { method, headers, ...(data ? { body: JSON.stringify(data) } : {}) });
    const value = await response.json();
    if (!response.ok || value.error) throw Error(typeof value.error === 'string' ? value.error : '请求失败，请检查连接设置。');
    return value;
  }
  function node(tag, value, className) {
    const element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    if (className) element.className = className;
    return element;
  }
  function button(label, action) {
    const b = node('button', label);
    b.type = 'button';
    b.addEventListener('click', () => run(action));
    return b;
  }
  async function run(fn) {
    if (busy) return;
    busy = true;
    document.querySelectorAll('button').forEach(b => { b.disabled = true; });
    $('status').textContent = '正在处理…';
    try { await fn(); } catch (error) {
      $('status').textContent = String(error.message).replace(/https?:\/\/[^\s）)"'<>]+/g, '[接口地址]').replace(/\b127(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[本机服务]');
    } finally {
      busy = false;
      document.querySelectorAll('button').forEach(b => { b.disabled = false; });
      $('save').disabled = !selected.size;
    }
  }
  function labelled(label, field) {
    const wrap = node('label', label);
    wrap.append(field);
    return wrap;
  }
  function modelCard(record) {
    const row = node('article', undefined, 'ptmod-nm-row');
    row.append(node('span', record.label || record.model, 'ptmod-nm-name'));
    row.append(node('span', `${record.wireApi === 'responses' ? 'Responses' : 'Chat Completions'} · ${Math.round(record.contextTokens / 1000)}K`, 'ptmod-nm-muted'));
    const settings = node('details');
    settings.append(node('summary', '模型设置'));
    const label = node('input'); label.value = record.label || record.model; label.maxLength = 200;
    const context = node('input'); context.type = 'number'; context.min = '8'; context.max = '10000'; context.value = record.contextTokens / 1000;
    const format = node('select');
    for (const [value, title] of [['chat','Chat Completions'],['responses','Responses']]) {
      const option = node('option', title); option.value = value; format.append(option);
    }
    format.value = record.wireApi || 'chat';
    const only = node('input'); only.type = 'checkbox'; only.checked = record.orchestratorOnly === true;
    const checks = new Map();
    const effortGroup = node('fieldset'); effortGroup.append(node('legend', '推理档位'));
    for (const effort of ['none','minimal','low','medium','high','xhigh','max']) {
      const check = node('input'); check.type = 'checkbox'; check.checked = (record.efforts || []).includes(effort);
      checks.set(effort, check);
      const wrap = node('label'); wrap.append(check, document.createTextNode(effort)); effortGroup.append(wrap);
    }
    const onlyWrap = node('label'); onlyWrap.append(only, document.createTextNode('仅在 Orchestrator 中显示'));
    settings.append(labelled('显示名称',label),labelled('上下文（K tokens）',context),labelled('接口格式',format),onlyWrap,effortGroup);
    settings.append(button('保存设置', async () => {
      await api('POST','/api/update',{id:record.id,label:label.value,contextTokens:Number(context.value)*1000,wireApi:format.value,orchestratorOnly:only.checked,effortOverride:[...checks].filter(([,check])=>check.checked).map(([effort])=>effort)});
      await refresh(); changed();
    }), button('恢复自动推理档位', async () => {
      await api('POST','/api/update',{id:record.id,effortOverride:null}); await refresh(); changed();
    }));
    const actions = node('div',undefined,'ptmod-nm-actions');
    actions.append(button('测试对话',async()=> {
      const result = await api('POST','/api/probe-chat',{id:record.id}); $('status').textContent = result.result;
    }),button('测试工具',async()=> {
      const result = await api('POST','/api/probe-tools',{id:record.id}); $('status').textContent = result.result.message;
    }),button('移除',async()=> {
      if (!window.confirm(`移除模型「${record.label || record.model}」？`)) { $('status').textContent='已取消。'; return; }
      await api('POST','/api/remove',{id:record.id}); await refresh(); changed();
    }));
    row.append(settings,actions);
    return row;
  }
  function changed() { $('restart').hidden=false; $('status').textContent='已保存。完成当前任务后重启配套宿主。'; }
  function resetDiscovery() { selected.clear(); discovered=[]; $('discovery').hidden=true; $('save').disabled=true; }
  function showSource(id) {
    const source=sources.find(item=>item.id===id);
    sourceId=source?.id || ''; $('source').value=sourceId;
    $('base-url').value=source?.baseUrl || ''; $('base-url').readOnly=Boolean(source);
    $('source-name').value=source?.name || ''; $('api-key').value='';
    $('api-key').placeholder=source?.hasKey?'已保存，留空复用；输入新 Key 可替换':'本机模型可留空';
    $('saved-key').textContent=source?.hasKey?'凭据已加密保存；获取模型时自动复用，不回显原 Key。':'地址会保存在本机，无 Key 的本机模型也可以保存。';
  }
  async function refreshSources(preferred) {
    const result=await api('GET','/api/sources'); sources=result.sources || [];
    const empty=node('option','添加新连接'); empty.value='';
    $('source').replaceChildren(empty,...sources.map(source=>{ const option=node('option',source.name); option.value=source.id; return option; }));
    showSource(preferred ?? result.selectedSourceId ?? sources[0]?.id ?? '');
  }
  async function saveSource() {
    if (!$('base-url').reportValidity()) throw Error('请填写有效的接口根地址。');
    const result=await api('POST','/api/sources/save',{...(sourceId?{sourceId}:{}),baseUrl:$('base-url').value,apiKey:$('api-key').value,name:$('source-name').value || undefined});
    await refreshSources(result.source.id); return result.source.id;
  }
  async function refresh() {
    const result = await api('GET','/api/connections');
    const records = result.connections || [];
    $('models').replaceChildren(...(records.length ? records.map(modelCard) : [node('p','尚未添加模型。','ptmod-nm-row ptmod-nm-muted')]));
    if (!records.length) $('setup').open = true;
  }
  function renderChoices() {
    const filter = $('filter').value.toLocaleLowerCase();
    $('choices').replaceChildren(...discovered.filter(m => m.id.toLocaleLowerCase().includes(filter)).map(m => {
      const wrap = node('label'); const check = node('input'); check.type='checkbox'; check.checked=selected.has(m.id);
      check.addEventListener('change',()=> { check.checked ? selected.add(m.id) : selected.delete(m.id); $('save').disabled=!selected.size; });
      wrap.append(check,document.createTextNode(m.id)); return wrap;
    }));
  }
  $('filter').addEventListener('input',renderChoices);
  $('source').addEventListener('change',()=>run(async()=> {
    const id=$('source').value; resetDiscovery(); showSource(id);
    if(id) await api('POST','/api/sources/select',{sourceId:id});
    $('status').textContent=id?'已选择保存的服务，可以直接获取模型。':'填写新服务的地址和可选 Key。';
  }));
  $('save-source').addEventListener('click',()=>run(async()=> {await saveSource(); $('status').textContent='连接已保存，下次打开会自动复用。';}));
  for (const id of ['base-url','api-key']) $(id).addEventListener('input',()=> { selected.clear();discovered=[];$('discovery').hidden=true;$('save').disabled=true; });
  $('add-form').addEventListener('submit',event=> {
    event.preventDefault();
    run(async()=> {
      if(sourceId && ($('api-key').value || $('source-name').value!==sources.find(item=>item.id===sourceId)?.name)) await saveSource();
      const result=await api('POST','/api/discover',sourceId?{sourceId}:{baseUrl:$('base-url').value,apiKey:$('api-key').value,name:$('source-name').value || undefined});
      if(result.sourceId)await refreshSources(result.sourceId);
      discovered=result.models || [];selected.clear();renderChoices();$('discovery').hidden=false;
      $('status').textContent=`已找到 ${discovered.length} 个模型。请选择要添加的模型。`;
    });
  });
  $('save').addEventListener('click',()=>run(async()=> {
    await api('POST','/api/save',{sourceId,models:discovered.filter(m=>selected.has(m.id))});
    $('api-key').value='';selected.clear();discovered=[];$('discovery').hidden=true;
    await refresh();$('setup').open=false;changed();
  }));
  Promise.all([refresh(),refreshSources()]).catch(error=> { $('status').textContent=error.message; });
});
