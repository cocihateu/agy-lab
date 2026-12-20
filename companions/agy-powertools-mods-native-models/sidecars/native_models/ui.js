'use strict';
window.addEventListener('DOMContentLoaded', () => {
  const $ = id => document.getElementById(id);
  const selected = new Set();
  let currentConnections = [];
  let discovered = [];
  let sources = [];
  let sourceId = '';
  let editingExisting = false;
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

  function button(label, action, className) {
    const b = node('button', label, className);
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

  function hostOf(baseUrl) {
    try { return new URL(baseUrl).host || baseUrl; } catch { return baseUrl || ''; }
  }

  function formatSourceOption(source) {
    const host = hostOf(source.baseUrl);
    if (!source.name || source.name === host || source.name === source.baseUrl) return host || source.baseUrl;
    return `${source.name} (${host})`;
  }

  function modelCard(record) {
    const row = node('article', undefined, 'ptmod-nm-row');
    const head = node('div', undefined, 'ptmod-nm-model-head');
    const titleWrap = node('div', undefined, 'ptmod-nm-model-title');
    titleWrap.append(node('span', record.label || record.model, 'ptmod-nm-name'));
    const wireLabel = record.wireApi === 'responses'
      ? 'Responses'
      : record.wireApi === 'anthropic'
        ? 'Anthropic Messages'
        : record.wireApi === 'gemini'
          ? 'Google Gemini REST'
          : 'Chat Completions';
    const effortCount = Array.isArray(record.efforts) ? record.efforts.length : 0;
    const contextInfo = record.discoveredContextTokens
      ? `上下文跟随服务 (${Math.round(record.discoveredContextTokens / 1000)}K)`
      : '上下文跟随服务';
    titleWrap.append(node('span', `${wireLabel} · 推理 ${effortCount} 档 · ${contextInfo}`, 'ptmod-nm-muted'));

    const actions = node('div', undefined, 'ptmod-nm-actions-inline');
    actions.append(
      button('测试工具调用', async () => {
        const result = await api('POST', '/api/probe-tools', { id: record.id });
        $('status').textContent = result.result.message;
      }),
      button('移除', async () => {
        if (!window.confirm(`移除模型「${record.label || record.model}」？`)) {
          $('status').textContent = '已取消。';
          return;
        }
        await api('POST', '/api/remove', { id: record.id });
        await refresh();
        changed();
      }, 'ptmod-nm-danger')
    );
    head.append(titleWrap, actions);

    const settings = node('details', undefined, 'ptmod-nm-settings');
    settings.append(node('summary', '模型设置'));
    const label = node('input');
    label.value = record.label || record.model;
    label.maxLength = 200;

    const format = node('select');
    for (const [value, title] of [['chat', 'Chat Completions'], ['responses', 'Responses'], ['anthropic', 'Anthropic Messages'], ['gemini', 'Google Gemini REST']]) {
      const option = node('option', title);
      option.value = value;
      format.append(option);
    }
    format.value = record.wireApi || 'chat';

    const only = node('input');
    only.type = 'checkbox';
    only.checked = record.orchestratorOnly === true;

    const checks = new Map();
    const effortGroup = node('fieldset');
    effortGroup.append(node('legend', '推理档位'));
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      const check = node('input');
      check.type = 'checkbox';
      check.checked = (record.efforts || []).includes(effort);
      checks.set(effort, check);
      const wrap = node('label');
      wrap.append(check, document.createTextNode(effort));
      effortGroup.append(wrap);
    }

    const onlyWrap = node('label', undefined, 'ptmod-nm-check');
    onlyWrap.append(only, document.createTextNode('仅在 Orchestrator 中显示'));
    const metaGrid = node('div', undefined, 'ptmod-nm-grid');
    metaGrid.append(labelled('显示名称', label), labelled('接口格式', format));
    settings.append(metaGrid, onlyWrap, effortGroup);

    const settingsActions = node('div', undefined, 'ptmod-nm-actions');
    settingsActions.append(
      button('保存设置', async () => {
        await api('POST', '/api/update', {
          id: record.id,
          label: label.value,
          wireApi: format.value,
          orchestratorOnly: only.checked,
          effortOverride: [...checks].filter(([, check]) => check.checked).map(([effort]) => effort)
        });
        await refresh();
        changed();
      }, 'ptmod-nm-primary'),
      button('恢复自动推理档位', async () => {
        await api('POST', '/api/update', { id: record.id, effortOverride: null });
        await refresh();
        changed();
      })
    );
    settings.append(settingsActions);
    row.append(head, settings);
    return row;
  }

  function changed() {
    $('restart').hidden = false;
    $('status').textContent = '已保存。完成当前任务后重启配套 Lab 宿主。';
  }

  function resetDiscovery() {
    selected.clear();
    discovered = [];
    $('select-all').checked = false;
    $('discovery').hidden = true;
    $('save').disabled = true;
  }

  function syncSourceVisibility() {
    const hasSelected = Boolean(sourceId);
    const showFields = !hasSelected || editingExisting;
    $('existing-source-bar').hidden = !hasSelected;
    $('source-fields').hidden = !showFields;
    $('base-url').required = !hasSelected;
    $('discover').hidden = hasSelected;
    $('save-source').hidden = !hasSelected || !editingExisting;
    $('cancel-edit').hidden = !hasSelected || !editingExisting;
    $('edit-source-toggle').textContent = editingExisting ? '收起编辑' : '编辑连接';
  }

  function showSource(id, { keepEdit = false } = {}) {
    const source = sources.find(item => item.id === id);
    sourceId = source?.id || '';
    $('source').value = sourceId;
    if (!sourceId) editingExisting = false;
    else if (!keepEdit) editingExisting = false;

    $('source-endpoint').textContent = source?.baseUrl || '';
    $('source-key-badge').textContent = source?.hasKey ? 'API Key 已保存' : '无 Key（本机服务）';
    $('base-url').value = source?.baseUrl || '';
    $('base-url').readOnly = Boolean(source);
    const host = hostOf(source?.baseUrl);
    $('source-name').value = source && source.name && source.name !== host ? source.name : '';
    $('wire-api').value = source?.wireApi || 'chat';
    $('api-key').value = '';
    $('api-key').placeholder = source?.hasKey ? '留空沿用已保存 Key；输入新 Key 可替换' : '本机模型可留空';
    $('saved-key').textContent = source
      ? (source.hasKey ? '凭据在本机加密保存；获取模型时自动复用，不回显原 Key。' : '接口地址已保存；无 Key 的本机服务可直接获取模型。')
      : '地址与 API Key 会加密保存在本机（本机 Magpie 若无鉴权可留空）。';
    syncSourceVisibility();
  }

  async function refreshSources(preferred) {
    const result = await api('GET', '/api/sources');
    sources = result.sources || [];
    const addNew = node('option', '+ 添加新服务');
    addNew.value = '';
    $('source').replaceChildren(
      ...sources.map(source => {
        const option = node('option', formatSourceOption(source));
        option.value = source.id;
        return option;
      }),
      addNew
    );
    showSource(preferred ?? result.selectedSourceId ?? sources[0]?.id ?? '');
  }

  async function saveSource() {
    if (!$('base-url').reportValidity()) throw Error('请填写有效的接口根地址。');
    const customName = $('source-name').value.trim();
    const result = await api('POST', '/api/sources/save', {
      ...(sourceId ? { sourceId } : {}),
      baseUrl: $('base-url').value,
      apiKey: $('api-key').value,
      name: customName,
      wireApi: $('wire-api').value || 'chat'
    });
    editingExisting = false;
    await refreshSources(result.source.id);
    return result.source.id;
  }

  async function runDiscover() {
    if (!sourceId && !$('base-url').reportValidity()) throw Error('请填写有效的接口根地址。');
    if (sourceId && ($('api-key').value || $('source-name').value.trim())) {
      await saveSource();
    }
    const wireApi = (!sourceId || editingExisting) ? ($('wire-api').value || 'chat') : (sources.find(s => s.id === sourceId)?.wireApi || undefined);
    const result = await api('POST', '/api/discover', sourceId
      ? { sourceId, ...(wireApi ? { wireApi } : {}) }
      : { baseUrl: $('base-url').value, apiKey: $('api-key').value, wireApi, name: $('source-name').value.trim() || undefined });
    if (result.sourceId && !sourceId) await refreshSources(result.sourceId);
    discovered = result.models || [];
    selected.clear();
    renderChoices();
    $('discovery').hidden = false;
    if (result.syncedModels > 0) {
      await refresh();
      $('restart').hidden = false;
      $('status').textContent = `已获取 ${discovered.length} 个模型，并已同步 ${result.syncedModels} 个现有模型的服务配置（重启宿主后生效）。`;
    } else {
      $('status').textContent = `已获取 ${discovered.length} 个模型。勾选后添加到列表；已有模型上下文跟随服务自动同步。`;
    }
  }

  async function refresh() {
    const result = await api('GET', '/api/connections');
    currentConnections = result.connections || [];
    $('models').replaceChildren(
      ...(currentConnections.length
        ? currentConnections.map(modelCard)
        : [node('p', '尚未添加模型，请在下方获取并勾选模型。', 'ptmod-nm-row ptmod-nm-muted')])
    );
  }

  function visibleDiscovered() {
    const filter = $('filter').value.toLocaleLowerCase();
    return discovered.filter(m => m.id.toLocaleLowerCase().includes(filter));
  }

  function syncSelectAllState(items = visibleDiscovered()) {
    $('select-all').checked = items.length > 0 && items.every(m => selected.has(m.id));
  }

  function renderChoices() {
    const existingIds = new Set(
      currentConnections
        .filter(c => !sourceId || !c.sourceId || c.sourceId === sourceId)
        .map(c => c.model)
    );
    const items = visibleDiscovered();
    $('choices').replaceChildren(...items.map(m => {
      const wrap = node('label', undefined, 'ptmod-nm-choice');
      const left = node('span', undefined, 'ptmod-nm-choice-main');
      const check = node('input');
      check.type = 'checkbox';
      check.checked = selected.has(m.id);
      check.addEventListener('change', () => {
        check.checked ? selected.add(m.id) : selected.delete(m.id);
        $('save').disabled = !selected.size;
        syncSelectAllState();
      });
      left.append(check, node('span', m.id));
      const meta = node('span', undefined, 'ptmod-nm-choice-meta');
      if (existingIds.has(m.id)) meta.append(node('span', '已添加', 'ptmod-nm-badge'));
      if (m.contextTokens) meta.append(node('span', `${Math.round(m.contextTokens / 1000)}K`, 'ptmod-nm-badge'));
      wrap.append(left, meta);
      return wrap;
    }));
    syncSelectAllState(items);
  }

  $('filter').addEventListener('input', renderChoices);
  $('select-all').addEventListener('change', () => {
    const items = visibleDiscovered();
    for (const item of items) {
      if ($('select-all').checked) selected.add(item.id);
      else selected.delete(item.id);
    }
    renderChoices();
    $('save').disabled = !selected.size;
  });

  $('source').addEventListener('change', () => run(async () => {
    const id = $('source').value;
    resetDiscovery();
    showSource(id);
    if (id) await api('POST', '/api/sources/select', { sourceId: id });
    $('status').textContent = id ? '已切换服务连接，可直接获取模型列表。' : '请填写新服务的接口地址和可选 API Key。';
  }));

  $('edit-source-toggle').addEventListener('click', () => {
    editingExisting = !editingExisting;
    syncSourceVisibility();
  });

  $('cancel-edit').addEventListener('click', () => {
    showSource(sourceId);
  });

  $('save-source').addEventListener('click', () => run(async () => {
    await saveSource();
    $('status').textContent = '服务连接已保存。';
  }));

  $('fetch-existing').addEventListener('click', () => run(runDiscover));

  for (const id of ['base-url', 'api-key']) {
    $(id).addEventListener('input', resetDiscovery);
  }

  $('add-form').addEventListener('submit', event => {
    event.preventDefault();
    run(runDiscover);
  });

  function toggleManualRow(force) {
    const next = typeof force === 'boolean' ? force : $('manual-row').hidden;
    $('manual-row').hidden = !next;
    $('manual-toggle').setAttribute('aria-expanded', String(next));
    if (next) $('manual-model-id').focus();
  }

  $('manual-toggle').addEventListener('click', () => toggleManualRow());
  $('manual-existing-toggle').addEventListener('click', () => toggleManualRow());

  $('manual-add').addEventListener('click', () => run(async () => {
    const modelId = $('manual-model-id').value.trim();
    if (!modelId) throw Error('请填写模型 ID。');
    if (!sourceId && !$('base-url').reportValidity()) throw Error('请填写有效的接口根地址。');
    const wireApi = (!sourceId || editingExisting) ? ($('wire-api').value || 'chat') : (sources.find(s => s.id === sourceId)?.wireApi || undefined);
    const payload = sourceId
      ? { sourceId, ...(wireApi ? { wireApi } : {}), models: [{ id: modelId }] }
      : { baseUrl: $('base-url').value, apiKey: $('api-key').value, name: $('source-name').value.trim() || undefined, wireApi, models: [{ id: modelId }] };
    const result = await api('POST', '/api/save', payload);
    $('manual-model-id').value = '';
    $('api-key').value = '';
    if (result.sourceId && !sourceId) await refreshSources(result.sourceId);
    toggleManualRow(false);
    await refresh();
    changed();
  }));

  $('save').addEventListener('click', () => run(async () => {
    const wireApi = (!sourceId || editingExisting) ? ($('wire-api').value || 'chat') : (sources.find(s => s.id === sourceId)?.wireApi || undefined);
    await api('POST', '/api/save', { sourceId, ...(wireApi ? { wireApi } : {}), models: discovered.filter(m => selected.has(m.id)) });
    $('api-key').value = '';
    resetDiscovery();
    await refresh();
    changed();
  }));

  Promise.all([refresh(), refreshSources()]).catch(error => {
    $('status').textContent = error.message;
  });
});
