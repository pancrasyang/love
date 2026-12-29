import {countryName, searchCities} from './city-data.js';
import {view, element, button, photograph} from './view.js';
import {createUploadQueue} from './upload.js';

const countries = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW'.split(' ');
const labels = countries.map(code => [code, countryName(code)]).sort((a, b) => a[1].localeCompare(b[1], 'zh-CN'));
const count = new Intl.NumberFormat('zh-CN');
let page, catalog;

function loadCatalog() {
  catalog ||= fetch('/assets/travel/cities.json').then(response => {
    if (!response.ok) throw Error('城市坐标库暂时无法加载，可手动添加。');
    return response.json();
  }).catch(error => { catalog = null; throw error; });
  return catalog;
}

function status(node, message = '', error = false) {
  node.textContent = message;
  node.hidden = !message;
  node.dataset.error = String(error);
}

function dateText(value) {
  if (!value) return '日期未填写';
  const [year, month, day] = value.split('-');
  return `${year}年${Number(month)}月${Number(day)}日`;
}

function sizeText(bytes) {
  return `${(Number(bytes || 0) / 1e6).toLocaleString('zh-CN', {maximumFractionDigits: 2})} MB`;
}

function field(form, name) {
  return form.elements.namedItem(name);
}

function createPage(root, owner) {
  const life = new AbortController(), {signal} = life;
  const byId = id => root.querySelector('#' + id);
  const mainStatus = byId('travelStatus');
  const albumStatus = byId('travelAlbumStatus');
  const cityForm = byId('travelCityForm');
  const uploadForm = byId('travelUploadForm');
  const photoForm = byId('travelPhotoForm');
  let cities = [], citySignature, current = null, currentInfo, selection, albumGroups = new Map();
  let visiblePhotos = [], photoIds = new Set(), albumCursor = null, hasMore = false, loadingPhotos = null, overviewRequest = 0;
  let map, mapRequest, focusOnLoad, editCity, editPhoto, catalogId, searchToken = 0, searchTimer;
  const formatPlace = (code, region) => [countryName(code), region].filter(Boolean).join(' · ');
  const hydrate = () => { if (!signal.aborted) void hydratePrivatePhotos(); };

  async function request(action, {params = {}, body, scope = signal} = {}) {
    scope.throwIfAborted();
    const query = new URLSearchParams({action, ...params});
    const options = {credentials: 'same-origin', cache: 'no-store', signal: scope};
    if (body !== undefined) {
      options.method = 'POST';
      options.headers = {'Content-Type': 'application/json', 'X-Love-Request': '1'};
      options.body = JSON.stringify(body);
    }
    const response = await fetch('/api/travel?' + query, options);
    const result = await response.json().catch(() => ({}));
    scope.throwIfAborted();
    if (response.status === 401 && isSessionFailure(result)) {
      clearPrivateView();
      showRoleChoices();
      $('authMessage').textContent = '登录已失效，请重新登录。';
    }
    if (!response.ok) throw Object.assign(Error(result.error || '旅行服务暂时无法连接。'), {code: result.code});
    return result;
  }
  const post = (action, body) => request(action, {body});
  const report = (error, node = mainStatus) => {
    if (!signal.aborted && error.name !== 'AbortError') status(node, error.message || '暂时无法完成，请重试。', true);
  };

  function setOptions(select, preferred) {
    const selected = preferred || select.value;
    select.replaceChildren(new Option('选择城市', ''), ...cities.map(city => new Option(`${city.name} · ${countryName(city.country_code)}`, city.id)));
    select.value = cities.some(city => city.id === selected) ? selected : '';
  }
  function updateCards() {
    const list = byId('travelCities');
    const nodes = cities.map(city => {
      const card = button('', 'city-card', {city: city.id});
      card.className = 'travel-city-card';
      card.setAttribute('aria-expanded', String(current === city.id));
      const face = element('span', 'travel-city-face', '✦');
      face.setAttribute('aria-hidden', 'true');
      if (city.cover_photo_id) face.append(photograph(city.cover_photo_id, {strict: true}));
      const title = element('span');
      const first = city.first_date ? dateText(city.first_date) : '';
      const last = city.last_date && city.last_date !== city.first_date ? `至 ${dateText(city.last_date)}` : '';
      title.append(element('strong', 'travel-city-name', city.name), element('span', 'travel-city-detail', `${countryName(city.country_code)} · ${count.format(city.photo_count)} 张`));
      if (first) title.append(element('span', 'travel-city-detail', [first, last].filter(Boolean).join(' ')));
      card.append(face, title);
      return card;
    });
    list.replaceChildren(...nodes);
    if (!nodes.length) list.append(element('p', 'travel-empty', '还没有旅行城市。添加一座城市，留下第一枚足迹。'));
    hydrate();
  }
  function updateStats() {
    byId('statCountries').textContent = count.format(new Set(cities.map(city => city.country_code)).size);
    byId('statCities').textContent = count.format(cities.length);
    byId('statPhotos').textContent = count.format(cities.reduce((total, city) => total + Number(city.photo_count), 0));
  }
  async function overview() {
    const version = ++overviewRequest, all = [];
    for (;;) {
      const result = await request('overview', {params: {offset: all.length}});
      all.push(...result.cities);
      if (signal.aborted || version !== overviewRequest) return;
      if (!result.more || !result.cities.length) break;
    }
    const signature = JSON.stringify(all);
    if (citySignature === signature) return;
    citySignature = signature;
    cities = all;
    if (current && !cities.some(city => city.id === current)) {
      selection?.abort(); closeOriginalPhoto();
      current = null; currentInfo = null; focusOnLoad = null;
      map?.select(null);
      resetPhotos();
      byId('travelAlbum').hidden = true;
    }
    updateStats();
    updateCards();
    setOptions(field(uploadForm, 'city_id'));
    setOptions(field(photoForm, 'city_id'));
    map?.setCities(cities);
  }

  let coverTimer;
  window.addEventListener('travel-thumbnail-ready', event => {
    if (currentInfo?.city.cover_photo_id !== event.detail) return;
    clearTimeout(coverTimer);
    coverTimer = setTimeout(() => void overview().catch(report), 150);
  }, {signal});
  function clusterMenu(group) {
    const list = byId('travelCluster');
    list.replaceChildren(...group.map(city => button(city.name, 'map-city', {city: city.id})), button('关闭', 'close-cluster'));
    list.hidden = false;
  }
  function openMap() {
    if (mapRequest || map || signal.aborted) return;
    const message = byId('travelMapStatus');
    message.hidden = false;
    message.textContent = '正在加载地图…';
    mapRequest = import('./world-map.js').then(module => module.createWorldMap({
      surface: byId('travelMap'), overlay: byId('travelMarkers'), onCity: id => void openCity(id).catch(report),
      onCluster: clusterMenu, onMarkerChange: hydrate, signal
    })).then(result => {
      if (signal.aborted) { result?.dispose(); return; }
      map = result;
      message.hidden = true;
      map.setCities(cities);
      map.select(current);
      if (focusOnLoad) map.focus(focusOnLoad);
    }).catch(() => {
      if (signal.aborted) return;
      message.textContent = '地图加载失败。仍可从下方打开城市相册。';
      const retry = button('重试地图', 'retry-map');
      retry.classList.add('travel-map-retry');
      message.append(retry);
    }).finally(() => { mapRequest = null; });
  }

  function focusCity(city) {
    focusOnLoad = city;
    map?.focus(city);
    byId('travelCluster').hidden = true;
  }
  function selectCard() {
    for (const card of byId('travelCities').querySelectorAll('[data-city]')) {
      card.setAttribute('aria-expanded', String(card.dataset.city === current));
    }
  }
  function resetPhotos() {
    visiblePhotos = []; photoIds.clear(); albumGroups = new Map(); albumCursor = null; hasMore = false; loadingPhotos = null;
    byId('travelPhotoGroups').replaceChildren();
    byId('travelMore').hidden = true;
    byId('travelMore').disabled = false;
    hydrate();
  }
  function addPhoto(row) {
    if (photoIds.has(row.id)) return;
    photoIds.add(row.id);
    visiblePhotos.push(row);
    const groupName = row.travel_date || '';
    let grid = albumGroups.get(groupName);
    if (!grid) {
      const group = element('section', 'travel-photo-group');
      grid = element('div', 'travel-photo-grid');
      group.append(element('h3', null, dateText(row.travel_date)), grid);
      albumGroups.set(groupName, grid);
      byId('travelPhotoGroups').append(group);
    }
    const card = element('article', 'travel-photo-card');
    const photo = button('查看照片', 'view-photo', {id: row.id});
    photo.className = 'travel-photo-view';
    photo.append(photograph(row.id, {author: row.author_id}));
    card.append(photo);
    if (row.description) card.append(element('p', 'travel-note', row.description));
    const actions = element('div', 'travel-actions');
    if (row.author_id === owner) actions.append(button('编辑照片', 'edit-photo', {id: row.id}));
    if (currentInfo?.city.author_id === owner) {
      const isCover = currentInfo.city.cover_photo_id === row.id;
      actions.append(button(isCover ? '取消封面' : '设为封面', isCover ? 'remove-cover' : 'cover', {id: row.id}));
    }
    if (actions.childNodes.length) card.append(actions);
    grid.append(card);
  }
  function loadPhotos() {
    if (loadingPhotos) return loadingPhotos;
    if (!selection || !current) return Promise.resolve();
    const selectionSignal = selection.signal;
    const more = byId('travelMore');
    more.disabled = true;
    const params = {city: current, order: byId('travelSort').value, ...albumCursor};
    const flight = request('photos', {params, scope: selectionSignal}).then(({photos, cursor}) => {
      for (const row of photos) addPhoto(row);
      albumCursor = cursor;
      hasMore = Boolean(cursor);
      more.hidden = !hasMore;
      status(albumStatus, visiblePhotos.length ? '' : '这座城市还没有旅行照片。');
      hydrate();
    }).finally(() => {
      if (loadingPhotos === flight) { loadingPhotos = null; more.disabled = false; }
    });
    loadingPhotos = flight;
    return flight;
  }
  async function openCity(id, {focus = false, scroll = true, resetSort = true} = {}) {
    const city = cities.find(row => row.id === id);
    if (!city) return;
    closeOriginalPhoto();
    selection?.abort();
    selection = new AbortController();
    const selectionSignal = selection.signal;
    current = id;
    currentInfo = null;
    selectCard();
    map?.select(id);
    if (focus) focusCity(city);
    byId('travelCluster').hidden = true;
    if (resetSort) byId('travelSort').value = 'newest';
    resetPhotos();
    const section = byId('travelAlbum'), title = byId('travelAlbumName');
    title.textContent = `${city.name}相册`;
    byId('travelAlbumDescription').textContent = formatPlace(city.country_code, city.region);
    byId('travelEditCity').hidden = true;
    byId('travelManageGroups').hidden = true;
    section.hidden = false;
    status(albumStatus, '正在加载相册…');
    if (scroll) {
      section.scrollIntoView({block: 'start', behavior: 'smooth'});
      title.focus({preventScroll: true});
    }
    try {
      currentInfo = await request('city', {params: {city: id}, scope: selectionSignal});
      byId('travelEditCity').hidden = currentInfo.city.author_id !== owner;
      byId('travelManageGroups').hidden = !currentInfo.albums.some(group => group.author_id === owner);
      const desc = currentInfo.city.description;
      if (desc) byId('travelAlbumDescription').textContent += ' · ' + desc;
      await loadPhotos();
    } catch (error) { report(error, albumStatus); }
  }
  function viewOriginal(id) {
    const canMove = (key, direction) => {
      const index = visiblePhotos.findIndex(photo => photo.id === key);
      return index >= 0 && (Boolean(visiblePhotos[index + direction]) || (direction === 1 && hasMore));
    };
    openOriginalPhoto(id, 'travel', {
      canMove,
      async neighbor(key, direction) {
        let index = visiblePhotos.findIndex(photo => photo.id === key);
        if (direction === 1 && !visiblePhotos[index + 1] && hasMore) {
          await loadPhotos();
          index = visiblePhotos.findIndex(photo => photo.id === key);
        }
        return visiblePhotos[index + direction]?.id;
      }
    });
  }

  const formMessage = form => form.querySelector('[data-form-status]');
  function showFields(values = {}) {
    const fields = byId('travelCityFields');
    fields.hidden = fields.disabled = false;
    byId('travelSaveCity').hidden = false;
    for (const name of ['name', 'name_en', 'country_code', 'region', 'longitude', 'latitude', 'first_date', 'description']) {
      field(cityForm, name).value = values[name] ?? (editCity && ['first_date','description'].includes(name) ? field(cityForm, name).value : '');
    }
  }
  function openCityForm(existing) {
    editCity = existing;
    catalogId = existing?.catalog_id ?? null;
    cityForm.reset();
    status(formMessage(cityForm));
    byId('travelCityResults').replaceChildren();
    byId('travelSearchStatus').textContent = '';
    byId('travelCityTitle').textContent = existing ? '编辑城市' : '添加城市';
    byId('travelSearchPane').hidden = false;
    byId('travelSearchStatus').textContent = existing ? '修改显示名保留原地点。更换城市时请重新搜索或手动录入。' : '';
    byId('travelDeleteCity').hidden = !existing;
    byId('travelSaveCity').hidden = !existing;
    const fields = byId('travelCityFields');
    fields.hidden = fields.disabled = !existing;
    if (existing) showFields(existing);
    byId('travelCityDialog').showModal();
  }
  async function citySearch() {
    const revision = ++searchToken;
    const query = byId('travelCitySearch').value.trim();
    const results = byId('travelCityResults'), feedback = byId('travelSearchStatus');
    results.replaceChildren();
    if (!query) { feedback.textContent = ''; return; }
    feedback.textContent = '正在搜索城市…';
    try {
      const data = await loadCatalog();
      if (revision !== searchToken || signal.aborted || !byId('travelCityDialog').open) return;
      const matches = searchCities(data, query);
      feedback.textContent = matches.length ? '选择城市，自动填入经纬度。' : '没有匹配的城市，可以手动录入。';
      for (const [id, name, english, code, region, longitude, latitude] of matches) {
        const label = [name, english !== name && english].filter(Boolean).join(' / ');
        const result = button(`${label} · ${formatPlace(code, region)}`, 'pick-result');
        result.onclick = () => {
          catalogId = id;
          showFields({name: name || english, name_en: english, country_code: code, region, longitude, latitude});
          feedback.textContent = `已选择 ${name || english}。`;
          results.replaceChildren();
          field(cityForm, 'name').focus();
        };
        results.append(result);
      }
    } catch (error) {
      if (revision === searchToken && !signal.aborted) feedback.textContent = error.message;
    }
  }
  async function saveCity() {
    const values = Object.fromEntries(new FormData(cityForm));
    await post('save-city', {
      ...values, id: editCity?.id, catalog_id: catalogId, longitude: Number(values.longitude), latitude: Number(values.latitude)
    }).then(async row => {
      byId('travelCityDialog').close();
      await overview();
      if (byId('travelUploadDialog').open) setOptions(field(uploadForm, 'city_id'), row.id);
      else await openCity(row.id, {focus: true, scroll: false});
    });
  }
  function showUpload() {
    setOptions(field(uploadForm, 'city_id'), current);
    status(formMessage(uploadForm));
    const dialog = byId('travelUploadDialog');
    dialog.showModal();
    void request('storage').then(usage => {
      if (dialog.open && !uploads.busy && Number(usage.bucket_bytes) >= 800000000) {
        status(formMessage(uploadForm), '照片桶用量已接近 1 GB，请留意剩余空间。');
      }
    }).catch(() => {});
  }
  const uploadRows = new Map(), dirtyRows = new Set();
  let uploadFrame = 0, latestStats;
  function renderUpload(items, changed, stats) {
    latestStats = stats;
    if (!changed) {
      byId('travelUploadProgress').hidden = false;
      const list = byId('travelUploadList');
      dirtyRows.clear(); uploadRows.clear();
      const fragment = document.createDocumentFragment();
      for (const item of items) {
        const text = element('div');
        const detail = element('p', 'travel-note', item.detail);
        text.append(element('strong', null, item.name), detail);
        const retry = button('重试', 'retry-upload', {index: String(item.index)});
        retry.hidden = true;
        const line = element('li', 'travel-file-row');
        line.append(text, retry); fragment.append(line);
        uploadRows.set(item.index, {detail, retry});
      }
      list.replaceChildren(fragment);
    } else dirtyRows.add(changed);
    if (uploadFrame) return;
    uploadFrame = requestAnimationFrame(() => {
      uploadFrame = 0;
      if (signal.aborted) return;
      for (const item of dirtyRows) {
        const row = uploadRows.get(item.index);
        row.detail.textContent = `${item.detail}${item.status === 'active' ? ` · ${item.progress}%` : ''}`;
        row.retry.hidden = item.status !== 'error';
      }
      dirtyRows.clear();
      const {completed, errors, progress} = latestStats;
      byId('travelBatchProgress').value = progress;
      byId('travelBatchCount').textContent = `${completed} / ${uploadRows.size} 张已归档${errors ? ` · ${errors} 张待重试` : ''}`;
      uploadForm.querySelector('[type="submit"]').disabled = uploads.busy;
    });
  }
  const uploads = createUploadQueue({request: post, signal, update: renderUpload, ready: queueTravelThumbnail,
    async session() {
      const {data, error} = await sb.auth.getSession();
      if (error || !data.session) throw Error('登录状态变化，请重新登录。');
      return data.session.access_token;
    },
    idle() { void (originalPhotoDialog ? overview() : refreshSelected()).catch(report); }
  });
  function startUpload() {
    const files = [...field(uploadForm, 'files').files];
    if (!files.length || uploads.busy) return;
    uploads.start(files, field(uploadForm, 'city_id').value, field(uploadForm, 'travel_date').value);
    field(uploadForm, 'files').value = '';
  }
  function openPhotoForm(id) {
    editPhoto = visiblePhotos.find(photo => photo.id === id);
    if (editPhoto?.author_id !== owner) return;
    photoForm.reset();
    setOptions(field(photoForm, 'city_id'), current);
    field(photoForm, 'travel_date').value = editPhoto.travel_date || '';
    field(photoForm, 'description').value = editPhoto.description;
    status(formMessage(photoForm));
    byId('travelPhotoDialog').showModal();
  }
  async function savePhoto() {
    await post('edit-photo', {id: editPhoto.id, ...Object.fromEntries(new FormData(photoForm))});
    byId('travelPhotoDialog').close();
    await refreshSelected();
  }
  async function refreshSelected() {
    await overview();
    if (current && cities.some(city => city.id === current)) await openCity(current, {scroll: false, resetSort: false});
  }
  async function setCover(id) {
    await post('cover-photo', {city_id: current, id});
    await refreshSelected();
  }
  function showGroups() {
    const list = byId('travelGroupList');
    status(byId('travelGroupStatus'));
    list.replaceChildren();
    for (const item of currentInfo.albums) {
      const row = element('div', 'travel-file-row');
      const total = Number(item.photo_count);
      row.append(element('strong', null, `${dateText(item.travel_date)} · ${total} 张`));
      if (item.author_id === owner) row.append(button('删除分组', 'delete-album', {id: item.id, total: String(total), date: dateText(item.travel_date)}));
      list.append(row);
    }
    byId('travelGroupsDialog').showModal();
  }
  async function removeRecord(action, id, prompt, feedback) {
    let token;
    if (action !== 'delete-photo') {
      const kind = action === 'delete-city' ? 'city' : 'album';
      const plan = await request('delete-plan', {params: {kind, id}});
      token = plan.token;
      const label = kind === 'city' ? plan.title + '及所有日期分组' : dateText(plan.title) + '分组';
      prompt = `删除${label}？将永久删除 ${plan.total - plan.pending} 张已归档照片和 ${plan.pending} 条待处理记录的原图及缩略图。`;
    }
    if (!window.confirm(prompt)) return false;
    status(feedback, '正在删除…');
    let result;
    do {
      result = await post(action, {id, confirm: true, token, expected_state: token ? undefined : 'ready'});
      token = result.token;
      for (const photo of result.removed || []) await forgetCachedPhoto(photo, 'travel');
    } while (!result.done);
    return true;
  }
  async function removeCity() {
    const city = editCity;
    const deleted = await removeRecord('delete-city', city.id, null, formMessage(cityForm));
    if (!deleted) return;
    byId('travelCityDialog').close();
    selection?.abort(); current = null; currentInfo = null;
    byId('travelAlbum').hidden = true;
    map?.select(null);
    resetPhotos();
    await overview();
  }
  async function removeAlbum(trigger) {
    const {id} = trigger.dataset;
    if (!await removeRecord('delete-album', id, null, byId('travelGroupStatus'))) return;
    byId('travelGroupsDialog').close();
    await refreshSelected();
  }
  async function removePhoto() {
    const {id} = editPhoto;
    if (!await removeRecord('delete-photo', id, '删除这张旅行照片、原图和缩略图？', formMessage(photoForm))) return;
    await forgetCachedPhoto(id, 'travel');
    byId('travelPhotoDialog').close();
    await refreshSelected();
  }

  function renderUsage(usage) {
    const box = byId('travelStorageUsage');
    const rows = element('dl', 'travel-storage-rows');
    for (const [key, name] of Object.entries({daily_original: '日常原图', daily_thumbnail: '日常缩略图', travel_original: '旅行原图', travel_thumbnail: '旅行缩略图', pending_bytes: '日常待发布原图', backup_bytes: '日常保留备份及未关联文件', other_bytes: '历史及其他文件', bucket_bytes: '照片桶合计'})) {
      rows.append(element('dt', null, name), element('dd', null, sizeText(usage[key])));
    }
    box.replaceChildren(rows, element('p', 'travel-note', Number(usage.bucket_bytes) >= 800000000 ?
      '照片桶用量已接近 Free 计划的 1 GB，请留意剩余空间。' : 'Supabase Free 包含 1 GB 文件存储。此处显示照片桶当前用量。'));
  }
  async function renderRecovery(offset = 0) {
    const box = byId('travelRecovery');
    if (!offset) box.textContent = '正在检查上传记录…';
    const rows = await request('recovery', {params: {offset}});
    if (!offset) box.replaceChildren();
    if (!rows.length && !offset) box.append(element('p', 'travel-note', '没有待处理记录。'));
    for (const row of rows) {
      const record = element('div', 'travel-file-row');
      const detail = element('div');
      const place = row.travel_albums?.travel_cities?.name || '旅行照片';
      detail.append(element('strong', null, `${place} · ${sizeText(row.bytes)}`), element('p', 'travel-note', row.state === 'pending' ? '待归档' : '待清理'));
      const actions = element('div', 'travel-actions');
      if (row.state === 'pending') actions.append(button('继续归档', 'recover-photo', {id: row.id}));
      actions.append(button(row.state === 'pending' ? '放弃上传' : '继续清理', 'discard-photo', {id: row.id, state: row.state}));
      record.append(detail, actions); box.append(record);
    }
    if (rows.length === 100) box.append(button('加载更多记录', 'more-recovery', {offset: String(offset + rows.length)}));
  }
  async function showStorage() {
    const usage = byId('travelStorageUsage');
    usage.textContent = '正在读取照片桶用量…';
    status(byId('travelRecoveryStatus'));
    byId('travelStorageDialog').showModal();
    await Promise.all([
      request('storage').then(renderUsage).catch(error => { usage.textContent = error.message; }),
      renderRecovery().catch(error => { byId('travelRecovery').textContent = error.message; })
    ]);
  }

  const commands = {
    'zoom-in': () => map?.zoomBy(1.35), 'zoom-out': () => map?.zoomBy(1 / 1.35),
    'reset-map': () => { focusOnLoad = null; byId('travelCluster').hidden = true; map?.reset(); },
    'retry-map': openMap,
    'close-cluster': () => { byId('travelCluster').hidden = true; },
    'map-city': trigger => openCity(trigger.dataset.city),
    'city-card': trigger => openCity(trigger.dataset.city, {focus: true}),
    'focus-city': () => { const row = cities.find(city => city.id === current); if (row) { focusCity(row); byId('travelMap').scrollIntoView({block: 'center', behavior: 'smooth'}); } },
    'add-city': () => openCityForm(), 'add-city-for-upload': () => openCityForm(),
    'edit-city': () => openCityForm(currentInfo.city), 'manual-city': () => { catalogId = null; showFields(); field(cityForm, 'name').focus(); },
    'delete-city': removeCity, 'delete-album': removeAlbum, 'delete-photo': removePhoto,
    'manage-groups': showGroups, upload: showUpload, 'retry-upload': trigger => uploads.retry(Number(trigger.dataset.index)),
    more: loadPhotos, 'view-photo': trigger => viewOriginal(trigger.dataset.id), 'edit-photo': trigger => openPhotoForm(trigger.dataset.id),
    cover: trigger => setCover(trigger.dataset.id), 'remove-cover': () => setCover(null), storage: showStorage,
    'more-recovery': async trigger => { await renderRecovery(Number(trigger.dataset.offset)); trigger.remove(); },
    async 'recover-photo'(trigger) {
      const {id} = await post('finalize-photo', {id: trigger.dataset.id});
      queueTravelThumbnail(id);
      await Promise.all([renderRecovery(), refreshSelected()]);
    },
    async 'discard-photo'(trigger) {
      if (!window.confirm('清理这条未完成记录和已写入的文件？')) return;
      try {
        await post('delete-photo', {id: trigger.dataset.id, confirm: true, expected_state: trigger.dataset.state});
      } catch (error) {
        if (['TRAVEL_CONFLICT','TRAVEL_NOT_FOUND'].includes(error.code)) {
          await Promise.allSettled([renderRecovery(), refreshSelected()]);
        }
        throw error;
      }
      await forgetCachedPhoto(trigger.dataset.id, 'travel');
      await Promise.all([renderRecovery(), refreshSelected()]);
    }
  };
  root.addEventListener('click', event => {
    const trigger = event.target.closest('button');
    if (!trigger) return;
    if (trigger.hasAttribute('data-close')) { trigger.closest('dialog').close(); return; }
    const action = trigger.dataset.action;
    if (!Object.hasOwn(commands, action)) return;
    const feedback = trigger.closest('form')?.querySelector('[data-form-status]') ||
      (trigger.closest('#travelGroupsDialog') ? byId('travelGroupStatus') : trigger.closest('#travelStorageDialog') ? byId('travelRecoveryStatus') : mainStatus);
    trigger.disabled = true;
    void Promise.resolve().then(() => commands[action](trigger)).catch(error => report(error, feedback)).finally(() => { trigger.disabled = false; });
  }, {signal});
  const country = field(cityForm, 'country_code');
  country.replaceChildren(new Option('选择国家或地区', ''), ...labels.map(([code, label]) => new Option(label, code)));
  country.onchange = () => {
    catalogId = null;
    byId('travelSearchStatus').textContent = '已切换为手动录入，请核对城市名称和经纬度。';
  };
  byId('travelCitySearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchToken++;
    searchTimer = setTimeout(citySearch, 130);
  }, {signal});
  byId('travelSort').addEventListener('change', () => {
    if (current) void openCity(current, {scroll: false, resetSort: false});
  }, {signal});
  for (const [form, submit] of [[cityForm, saveCity], [uploadForm, startUpload], [photoForm, savePhoto]]) {
    form.addEventListener('submit', event => {
      event.preventDefault();
      const control = form.querySelector('[type="submit"]');
      control.disabled = true;
      status(formMessage(form));
      void Promise.resolve().then(submit).catch(error => report(error, formMessage(form))).finally(() => {
        control.disabled = form === uploadForm && uploads.busy;
      });
    }, {signal});
  }
  return {
    refresh() {
      resumePhotoLoads(owner);
      root.hidden = false;
      openMap();
      const selected = current;
      const before = cities.find(city => city.id === selected);
      void overview().then(() => {
        if (!current || selected !== current || signal.aborted || document.querySelector('dialog[open]')) return;
        const after = cities.find(city => city.id === current);
        if (after && before && JSON.stringify(before) !== JSON.stringify(after)) {
          return openCity(current, {scroll: false, resetSort: false});
        }
      }).catch(error => {
        report(error);
        if (!signal.aborted) {
          const retry = button('重新加载', 'retry-overview');
          commands['retry-overview'] = async () => { await overview(); status(mainStatus); };
          mainStatus.append(retry);
        }
      });
    },
    clear() {
      life.abort(); selection?.abort(); clearTimeout(searchTimer); clearTimeout(coverTimer);
      cancelAnimationFrame(uploadFrame); map?.dispose(); root.replaceChildren(); root.hidden = true;
    }
  };
}

export function show() {
  if (!currentProfile) return;
  const root = $('travelPage');
  if (!page) {
    if (!document.querySelector('link[data-travel-styles]')) {
      const link = element('link');
      link.rel = 'stylesheet'; link.href = '/assets/travel/travel.css'; link.dataset.travelStyles = '1';
      document.head.append(link);
    }
    root.innerHTML = view;
    page = createPage(root, currentProfile.id);
  }
  page.refresh();
}

export function clear() {
  page?.clear();
  page = null;
}
