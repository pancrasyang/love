const MAX_SIZE = 10 * 1024 * 1024;
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const UPLOAD_CONCURRENCY = 2;

async function fingerprint(file) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function sendFile(upload, file, token, signal, update) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = new XMLHttpRequest();
    const cancel = () => request.abort();
    const finish = error => {
      signal.removeEventListener('abort', cancel);
      if (error) reject(error); else resolve();
    };
    request.open('POST', upload.upload_url);
    request.timeout = 120000;
    request.setRequestHeader('Content-Type', file.type);
    request.setRequestHeader('apikey', upload.upload_key);
    request.setRequestHeader('Authorization', 'Bearer ' + token);
    request.setRequestHeader('x-upsert', 'false');
    request.upload.onprogress = event => { if (event.lengthComputable) update(event.loaded / event.total); };
    request.onload = () => finish(request.status >= 200 && request.status < 300 ? null : Error('原图上传失败，可单独重试。'));
    request.onerror = () => finish(Error('上传连接中断，请重试。'));
    request.ontimeout = () => finish(Error('上传超时，请重试。'));
    request.onabort = () => finish(signal.reason || Error('上传已取消。'));
    signal.addEventListener('abort', cancel, {once: true});
    request.send(file);
  });
}

export function createUploadQueue({request, session, signal, update, ready, idle}) {
  let items = [], active = 0;
  async function process(item) {
    const {file, cityId, date} = item;
    if (!TYPES.has(file.type) || !file.size || file.size > MAX_SIZE) throw Error('仅支持单张 10 MB 以内的 JPEG、PNG 或 WebP。');
    item.hash ||= await fingerprint(file);
    signal.throwIfAborted();
    item.detail = '准备上传';
    update(items);
    const upload = await request('reserve-photo', {city_id: cityId, travel_date: date, sha256: item.hash, type: file.type, size: file.size});
    if (upload.state === 'ready') return upload.id;
    if (upload.resume || item.uploaded) {
      try {
        await request('finalize-photo', {id: upload.id});
        return upload.id;
      } catch (error) {
        if (error.code !== 'TRAVEL_CONFLICT') throw error;
      }
    }
    const token = await session();
    item.detail = '上传原图';
    update(items);
    let uploadError;
    try {
      await sendFile(upload, file, token, signal, ratio => { item.progress = Math.min(95, Math.round(ratio * 95)); update(items); });
      item.uploaded = true;
      item.progress = 95;
    } catch (error) { uploadError = error; }
    signal.throwIfAborted();
    item.detail = '核验并归档';
    update(items);
    try {
      await request('finalize-photo', {id: upload.id});
    } catch (error) {
      throw error.code === 'TRAVEL_CONFLICT' && uploadError ? uploadError : error;
    }
    return upload.id;
  }
  function run() {
    if (signal.aborted) return;
    while (active < UPLOAD_CONCURRENCY) {
      const item = items.find(candidate => candidate.status === 'queued');
      if (!item) break;
      active++;
      item.status = 'active';
      item.detail = '读取文件';
      update(items);
      void process(item).then(id => {
        if (signal.aborted) return;
        item.status = 'ready';
        item.progress = 100;
        item.detail = '已归档';
        ready(id);
      }).catch(error => {
        if (signal.aborted) return;
        item.status = 'error';
        item.detail = error.message || '上传失败，请重试。';
      }).finally(() => {
        active--;
        if (signal.aborted) return;
        update(items);
        if (!active && items.every(row => row.status !== 'queued')) idle(items);
        run();
      });
    }
  }
  return {
    get busy() { return active > 0; },
    start(files, cityId, date) {
      if (active) return;
      items = files.map((file, index) => ({file, index, cityId, date, status: 'queued', progress: 0, detail: '等待上传'}));
      update(items);
      run();
    },
    retry(index) {
      const item = items[index];
      if (item?.status !== 'error') return;
      item.status = 'queued';
      item.detail = '等待重试';
      update(items);
      run();
    }
  };
}
