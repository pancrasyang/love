export const view = `
  <header class="travel-heading">
    <div><h1>旅行足迹</h1><p>一起去过的城市，和留在照片里的日子。</p></div>
    <div class="travel-actions">
      <button class="ghost" type="button" data-action="storage">存储与上传记录</button>
      <button class="secondary" type="button" data-action="add-city">添加城市</button>
      <button class="primary" type="button" data-action="upload">上传照片</button>
    </div>
  </header>
  <p class="travel-status" id="travelStatus" role="status" hidden></p>
  <dl class="travel-stats" aria-label="足迹统计">
    <div><dt>国家和地区</dt><dd id="statCountries">—</dd></div>
    <div><dt>到访城市</dt><dd id="statCities">—</dd></div>
    <div><dt>旅行照片</dt><dd id="statPhotos">—</dd></div>
  </dl>
  <section class="travel-panel" aria-labelledby="travelMapTitle">
    <div class="travel-panel-head"><h2 id="travelMapTitle">世界地图</h2>
      <div class="travel-actions travel-zoom" aria-label="地图视角">
        <button class="ghost" type="button" data-action="zoom-in" aria-label="放大地图">+</button>
        <button class="ghost" type="button" data-action="zoom-out" aria-label="缩小地图">−</button>
        <button class="ghost" type="button" data-action="reset-map">全球视角</button>
      </div>
    </div>
    <div class="travel-map-box">
      <div id="travelMap" class="travel-map-canvas" aria-label="可缩放和拖动的全球地图"></div>
      <div id="travelMarkers" class="travel-map-overlay"></div>
      <p id="travelMapStatus" class="travel-map-status" role="status">正在加载地图…</p>
      <div id="travelCluster" class="travel-cluster-list" hidden></div>
    </div>
    <a class="travel-credit" href="https://www.naturalearthdata.com/about/terms-of-use/" target="_blank" rel="noreferrer">底图 · Natural Earth</a>
  </section>
  <section class="travel-panel" aria-labelledby="travelCitiesTitle">
    <div class="travel-panel-head"><h2 id="travelCitiesTitle">城市相册</h2></div>
    <div id="travelCities" class="travel-cities"></div>
  </section>
  <section class="travel-panel travel-album" id="travelAlbum" aria-labelledby="travelAlbumName" hidden>
    <div class="travel-panel-head">
      <div><h2 id="travelAlbumName" tabindex="-1"></h2><p id="travelAlbumDescription" class="travel-description"></p></div>
      <div class="travel-actions">
        <button class="ghost travel-small" type="button" data-action="focus-city">地图定位</button>
        <button class="ghost travel-small" type="button" data-action="edit-city" id="travelEditCity" hidden>编辑城市</button>
        <button class="secondary travel-small" type="button" data-action="upload">上传照片</button>
      </div>
    </div>
    <div class="travel-album-tools">
      <label>旅行时间 <select id="travelSort"><option value="newest">最新在前</option><option value="oldest">最早在前</option></select></label>
      <button class="ghost travel-small" type="button" data-action="manage-groups" id="travelManageGroups" hidden>管理日期分组</button>
    </div>
    <p id="travelAlbumStatus" class="travel-status" role="status" hidden></p>
    <div id="travelPhotoGroups"></div>
    <button class="ghost" type="button" id="travelMore" data-action="more" hidden>加载更多照片</button>
  </section>
  <dialog class="travel-dialog" id="travelCityDialog" aria-labelledby="travelCityTitle">
    <form id="travelCityForm">
      <header class="travel-dialog-head"><h2 id="travelCityTitle">添加城市</h2><button class="ghost travel-small" type="button" data-close>关闭</button></header>
      <div id="travelSearchPane">
        <label>搜索城市<input type="search" id="travelCitySearch" placeholder="输入城市中文名或英文名" autocomplete="off" maxlength="120" aria-controls="travelCityResults"></label>
        <p id="travelSearchStatus" class="travel-note" role="status"></p>
        <div id="travelCityResults" class="travel-search-results"></div>
        <button class="ghost travel-small" type="button" data-action="manual-city">手动录入坐标</button>
        <a class="travel-credit" href="https://www.geonames.org/export/" target="_blank" rel="noreferrer">城市坐标 · GeoNames（CC BY 4.0）</a>
      </div>
      <fieldset id="travelCityFields" hidden disabled>
        <label>城市名称<input name="name" required maxlength="120"></label>
        <label>英文名称（选填）<input name="name_en" maxlength="120"></label>
        <div class="travel-field-row">
          <label>国家或地区<select name="country_code" required></select></label>
          <label>州、省或行政区（选填）<input name="region" maxlength="120"></label>
        </div>
        <div class="travel-field-row">
          <label>经度<input name="longitude" type="number" required min="-180" max="180" step="any" inputmode="decimal"></label>
          <label>纬度<input name="latitude" type="number" required min="-90" max="90" step="any" inputmode="decimal"></label>
        </div>
        <label>首次旅行日期（选填）<input type="date" name="first_date"></label>
        <label>城市简介（选填）<textarea name="description" rows="2" maxlength="2000"></textarea></label>
      </fieldset>
      <p class="travel-status" data-form-status role="status" hidden></p>
      <div class="travel-form-actions">
        <button class="primary" id="travelSaveCity" type="submit" hidden>保存城市</button>
        <button class="ghost travel-danger" id="travelDeleteCity" type="button" data-action="delete-city" hidden>删除城市</button>
      </div>
    </form>
  </dialog>
  <dialog class="travel-dialog" id="travelUploadDialog" aria-labelledby="travelUploadTitle">
    <form id="travelUploadForm">
      <header class="travel-dialog-head"><h2 id="travelUploadTitle">上传旅行照片</h2><button class="ghost travel-small" type="button" data-close>关闭</button></header>
      <label>选择城市<select name="city_id" required></select></label>
      <button class="ghost travel-small" type="button" data-action="add-city-for-upload">添加城市</button>
      <label>旅行日期（选填）<input type="date" name="travel_date"></label>
      <label>选择照片<input type="file" name="files" accept="image/jpeg,image/png,image/webp" multiple required></label>
      <p class="travel-note">JPEG、PNG 或 WebP，单张不超过 10 MB。</p>
      <div class="travel-form-actions"><button class="primary" type="submit">开始上传</button></div>
      <p class="travel-status" data-form-status role="status" hidden></p>
      <div id="travelUploadProgress" hidden>
        <label>本批上传进度<progress id="travelBatchProgress" max="100" value="0"></progress></label>
        <p id="travelBatchCount" class="travel-note" role="status"></p>
        <ul id="travelUploadList" class="travel-upload-list"></ul>
      </div>
    </form>
  </dialog>
  <dialog class="travel-dialog" id="travelPhotoDialog" aria-labelledby="travelPhotoEditTitle">
    <form id="travelPhotoForm">
      <header class="travel-dialog-head"><h2 id="travelPhotoEditTitle">编辑照片</h2><button class="ghost travel-small" type="button" data-close>关闭</button></header>
      <label>所属城市<select name="city_id" required></select></label>
      <label>旅行日期（选填）<input type="date" name="travel_date"></label>
      <label>照片描述<textarea name="description" maxlength="2000" rows="3"></textarea></label>
      <p class="travel-status" data-form-status role="status" hidden></p>
      <div class="travel-form-actions"><button class="primary" type="submit">保存照片</button><button class="ghost travel-danger" type="button" data-action="delete-photo">删除照片</button></div>
    </form>
  </dialog>
  <dialog class="travel-dialog" id="travelStorageDialog" aria-labelledby="travelStorageTitle">
    <header class="travel-dialog-head"><h2 id="travelStorageTitle">存储与上传记录</h2><button class="ghost travel-small" type="button" data-close>关闭</button></header>
    <div id="travelStorageUsage"></div>
    <h3>待处理上传及删除</h3>
    <p id="travelRecoveryStatus" class="travel-status" role="status" hidden></p><div id="travelRecovery"></div>
  </dialog>
  <dialog class="travel-dialog" id="travelGroupsDialog" aria-labelledby="travelGroupsTitle">
    <header class="travel-dialog-head"><h2 id="travelGroupsTitle">管理日期分组</h2><button class="ghost travel-small" type="button" data-close>关闭</button></header>
    <p class="travel-status" id="travelGroupStatus" role="status" hidden></p><div id="travelGroupList"></div>
  </dialog>
`;

export function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

export function button(label, action, data = {}) {
  const node = element('button', 'ghost travel-small', label);
  node.type = 'button';
  node.dataset.action = action;
  Object.assign(node.dataset, data);
  return node;
}

export function photograph(id, {strict = false, author} = {}) {
  const image = element('img');
  image.alt = '';
  image.decoding = 'async';
  image.dataset.legacyId = id;
  image.dataset.legacyKind = 'travel';
  image.dataset.photoVariant = 'thumbnail';
  if (strict) image.dataset.photoThumbnailOnly = 'true';
  if (author) image.dataset.photoAuthorId = author;
  return image;
}
