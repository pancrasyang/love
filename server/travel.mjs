import {privateResponse, csrf, authenticate, upstream, ApiError, failure} from './session.mjs';
import {requirePreviewWriteTarget} from './storage-target.mjs';
import {UUID, IMAGE_TYPES, storagePath, thumbnailPath, storageServiceCredentials, readAuthorizedPhoto} from './storage-photos.mjs';
import catalog from '../assets/travel/cities.json' with {type: 'json'};
import {cityNames, normalizeCityName} from '../assets/travel/city-data.js';

const byCatalogId = new Map(catalog.map(row => [row[0], row]));
const catalogNames = new Map();
for (const row of catalog) {
  for (const name of new Set(cityNames(row).map(normalizeCityName))) {
    const key = row[3] + ':' + name;
    if (!catalogNames.has(key)) catalogNames.set(key, []);
    catalogNames.get(key).push(row);
  }
}

const MAX_SIZE = 10 * 1024 * 1024;
const CITY_FIELDS = 'id,author_id,catalog_id,name,name_en,country_code,region,longitude,latitude,first_date,description,cover_photo_id';
const PHOTO_STATUS_FIELDS = 'id,album_id,author_id,original_path,content_type,bytes,state,sha256';

function inputError(message = '旅行记录参数不正确。') {
  return new ApiError(400, message, 'TRAVEL_INPUT');
}

function missing() {
  return new ApiError(404, '记录不存在，或你没有管理权限。', 'TRAVEL_NOT_FOUND');
}

function conflict(message = '记录已存在，可直接打开已有相册。') {
  return new ApiError(409, message, 'TRAVEL_CONFLICT');
}

function identifier(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw inputError();
  return value.toLowerCase();
}

function field(value, max, {required = false} = {}) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) throw inputError();
  return value.trim();
}

function date(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) throw inputError('请选择有效旅行日期。');
  const parsed = new Date(value + 'T00:00:00Z');
  if (Number.isNaN(+parsed) || !parsed.toISOString().startsWith(value)) throw inputError('请选择有效旅行日期。');
  return value;
}

function coordinate(value, bound) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > bound) throw inputError('请输入有效的城市经纬度。');
  return value;
}

async function database(path, {token, method = 'GET', data, prefer} = {}) {
  const headers = {...(token ? {} : storageServiceCredentials())};
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const response = await upstream('/rest/v1/' + path, token, {
    method, headers, ...(data === undefined ? {} : {body: JSON.stringify(data)})
  }, 'TRAVEL_DATA');
  if (response.ok) return response.status === 204 ? null : response.json();
  const detail = await response.json().catch(() => ({}));
  if (response.status === 409 || detail.code === '23505') throw conflict();
  if (detail.code === '23514' || detail.code === '23503') throw inputError('记录关联有误或目标已被删除，请刷新后重试。');
  if (response.status === 401 || response.status === 403) throw new ApiError(403, '旅行记录访问被拒绝。', 'TRAVEL_DENIED');
  throw new ApiError(503, '旅行记录服务暂时无法使用，请稍后重试。', 'TRAVEL_DATA');
}

function table(name, params, options) {
  return database(name + '?' + new URLSearchParams(params), options);
}

function rpc(name, data, token) {
  return database('rpc/' + name, {method: 'POST', data, token});
}

function write(name, method, params, data, {ignore = false} = {}) {
  return table(name, params, {method, data, prefer: (ignore ? 'resolution=ignore-duplicates,' : '') + 'return=representation'});
}

function pageNumber(value) {
  const number = Number(value || 0);
  if (!Number.isSafeInteger(number) || number < 0 || number > 1000000) throw inputError();
  return number;
}

function cityData(body, existing) {
  let name = field(body.name, 120, {required: true});
  let nameEn = field(body.name_en, 120);
  let country = field(body.country_code, 2, {required: true});
  let region = field(body.region, 120);
  if (!/^[A-Z]{2}$/.test(country)) throw inputError('请选择所属国家或地区。');
  const longitude = coordinate(body.longitude, 180);
  const latitude = coordinate(body.latitude, 90);
  let match;
  if (!existing) {
    if (body.catalog_id != null) {
      match = byCatalogId.get(body.catalog_id);
      if (!match || match[3] !== country) throw inputError('城市搜索结果已经变化，请重新选择。');
    } else {
      const matches = [...new Set([name, nameEn].flatMap(value => catalogNames.get(country + ':' + normalizeCityName(value)) || []))];
      const candidates = region ? matches.filter(row => normalizeCityName(row[4]) === normalizeCityName(region)) : matches;
      const nearby = matches.filter(row => Math.abs(row[5] - longitude) < .35 && Math.abs(row[6] - latitude) < .35);
      match = nearby.length === 1 ? nearby[0] : candidates.length === 1 ? candidates[0] : null;
      if (!match && candidates.length > 1) throw inputError('有多座同名城市，请从搜索结果选择或填写所属地区。');
    }
    if (match) {
      [, name, nameEn, country, region] = match;
      name ||= nameEn;
    }
  }
  return {
    ...(existing ? {} : {catalog_id: match?.[0] ?? null}), name, name_en: nameEn,
    country_code: country, region, longitude, latitude, first_date: date(body.first_date), description: field(body.description, 2000)
  };
}

async function cityRecord(city, token) {
  const [row] = await table('travel_cities', {id: 'eq.' + city, select: CITY_FIELDS}, {token});
  if (!row) throw missing();
  return row;
}

async function saveCity(body, {user, access_token: token}) {
  if (!body.id) {
    const [row] = await write('travel_cities', 'POST', {select: CITY_FIELDS}, {...cityData(body), author_id: user.id});
    return row;
  }
  const id = identifier(body.id);
  const previous = await cityRecord(id, token);
  if (previous.author_id !== user.id) throw missing();
  const [row] = await write('travel_cities', 'PATCH', {id: 'eq.' + id, author_id: 'eq.' + user.id, select: CITY_FIELDS}, cityData(body, previous));
  if (!row) throw missing();
  return row;
}

async function placeAlbum(cityId, travelDate, userId) {
  const [inserted] = await write('travel_albums', 'POST', {on_conflict: 'city_id,travel_date', select: 'id'}, {
    city_id: cityId, travel_date: travelDate, author_id: userId
  }, {ignore: true});
  if (inserted) return inserted.id;
  const [row] = await table('travel_albums', {city_id: 'eq.' + cityId, travel_date: travelDate ? 'eq.' + travelDate : 'is.null', select: 'id'});
  if (!row) throw conflict('旅行日期分组刚刚变化，请重试。');
  return row.id;
}

async function reservePhoto(body, {user, access_token: token}) {
  const city = identifier(body.city_id);
  const travelDate = date(body.travel_date);
  const {type, size, sha256} = body;
  if (!IMAGE_TYPES.includes(type) || !Number.isInteger(size) || size < 1 || size > MAX_SIZE || !/^[0-9a-f]{64}$/.test(sha256 || '')) {
    throw inputError('请选择不超过 10 MB 的 JPEG、PNG 或 WebP 照片。');
  }
  const bucket = await upstream('/storage/v1/bucket/love-photos', token, {}, 'STORAGE_CONFIG');
  if (!bucket.ok || (await bucket.json()).public !== false) throw new ApiError(503, '私人照片存储尚未启用。', 'TRAVEL_BUCKET');
  const album = await placeAlbum(city, travelDate, user.id);
  const [inserted] = await write('travel_photos', 'POST', {
    on_conflict: 'album_id,author_id,sha256', select: PHOTO_STATUS_FIELDS
  }, {album_id: album, author_id: user.id, sha256, content_type: type, bytes: size}, {ignore: true});
  const [existing] = inserted ? [inserted] : await table('travel_photos', {
    album_id: 'eq.' + album, author_id: 'eq.' + user.id, sha256: 'eq.' + sha256, select: PHOTO_STATUS_FIELDS
  });
  if (!existing || existing.state === 'deleting' || existing.bytes !== size || existing.content_type !== type) {
    throw conflict('这张照片的上一次操作尚未完成，请在上传记录中处理后重试。');
  }
  const {id, state, original_path: path} = existing;
  if (state === 'ready') return {id, state};
  return {id, state, resume: !inserted, upload_url: process.env.SUPABASE_URL + '/storage/v1/object/love-photos/' + storagePath(path), upload_key: process.env.SUPABASE_PUBLISHABLE_KEY};
}

async function ownedPhoto(id, userId) {
  const [row] = await table('travel_photos', {id: 'eq.' + id, author_id: 'eq.' + userId, select: PHOTO_STATUS_FIELDS});
  if (!row) throw missing();
  return row;
}

async function finalizePhoto(body, {user}) {
  const id = identifier(body.id);
  const photo = await ownedPhoto(id, user.id);
  if (photo.state === 'ready') return {id, state: 'ready'};
  if (photo.state !== 'pending') throw conflict('照片正在删除。');
  const object = await readAuthorizedPhoto(storagePath(photo.original_path), {method: 'HEAD'}, 'TRAVEL_OBJECT');
  const tag = /^"([A-Za-z0-9._-]{1,128})"$/.exec(object.headers.get('ETag') || '');
  if (object.status === 400 || object.status === 404) throw conflict('原图尚未上传成功，请重新选择原文件上传。');
  if (!object.ok) throw new ApiError(503, '无法核验已上传照片，可在上传记录中重试归档。', 'TRAVEL_UPLOAD_VERIFY');
  if (!tag || Number(object.headers.get('Content-Length')) !== photo.bytes || object.headers.get('Content-Type')?.split(';')[0] !== photo.content_type) {
    throw inputError('上传文件校验失败，请清理这条未完成记录后重传。');
  }
  const [row] = await write('travel_photos', 'PATCH', {id: 'eq.' + id, author_id: 'eq.' + user.id, state: 'eq.pending', select: 'id'}, {
    state: 'ready', version: tag[1]
  });
  if (!row && (await ownedPhoto(id, user.id)).state !== 'ready') throw conflict('照片状态已变化，请刷新。');
  return {id, state: 'ready'};
}

async function deletePhoto(id, userId, {album} = {}) {
  // Persist the deletion intent before touching Storage so interruption is retryable.
  const [photo] = await write('travel_photos', 'PATCH', {id: 'eq.' + id, author_id: 'eq.' + userId, select: PHOTO_STATUS_FIELDS,
    ...(album ? {album_id: 'eq.' + album} : {})}, {state: 'deleting'});
  if (!photo) {
    if (album) return false;
    throw missing();
  }
  const removed = await upstream('/storage/v1/object/love-photos', null, {
    method: 'DELETE', redirect: 'error', headers: {...storageServiceCredentials(), 'Content-Type': 'application/json'},
    body: JSON.stringify({prefixes: [photo.original_path, thumbnailPath(photo.original_path)]})
  }, 'TRAVEL_DELETE');
  await removed.body?.cancel();
  if (!removed.ok) throw new ApiError(503, '照片文件暂未清理，可在上传记录中继续删除。', 'TRAVEL_DELETE_RETRY');
  await write('travel_photos', 'DELETE', {id: 'eq.' + id, author_id: 'eq.' + userId, state: 'eq.deleting', select: 'id'});
  return true;
}

async function editPhoto(body, {user}) {
  const id = identifier(body.id);
  const city = identifier(body.city_id);
  const travelDate = date(body.travel_date);
  await ownedPhoto(id, user.id);
  const album = await placeAlbum(city, travelDate, user.id);
  const [row] = await write('travel_photos', 'PATCH', {id: 'eq.' + id, author_id: 'eq.' + user.id, state: 'eq.ready', select: 'id'}, {
    album_id: album, description: field(body.description, 2000)
  });
  if (!row) throw missing();
  return row;
}

async function coverPhoto(body, {user}) {
  const city = identifier(body.city_id);
  const photo = body.id == null ? null : identifier(body.id);
  const [row] = await write('travel_cities', 'PATCH', {id: 'eq.' + city, author_id: 'eq.' + user.id, select: 'id'}, {cover_photo_id: photo});
  if (!row) throw missing();
  return row;
}

const GROUP_DELETE_BATCH = 8;
async function deleteGroup(body, {user}, isCity) {
  const id = identifier(body.id);
  if (body.confirm !== true) throw inputError('请确认删除记录及其照片。');
  const type = isCity ? 'travel_cities' : 'travel_albums';
  const [owner] = await table(type, {id: 'eq.' + id, author_id: 'eq.' + user.id, select: 'id'});
  if (!owner) throw missing();
  const albums = isCity ? {select: 'id', city_id: 'eq.' + id} : {select: 'id', id: 'eq.' + id};
  const photoScope = isCity ? {select: 'id,album_id,travel_albums!inner(city_id)', 'travel_albums.city_id': 'eq.' + id} : {select: 'id,album_id', album_id: 'eq.' + id};
  const [partnerAlbum, partnerPhoto] = await Promise.all([
    table('travel_albums', {...albums, author_id: 'neq.' + user.id, limit: '1'}),
    table('travel_photos', {...photoScope, author_id: 'neq.' + user.id, limit: '1'})
  ]);
  if (partnerAlbum.length || partnerPhoto.length) throw conflict('此记录包含对方创建的日期分组或照片。请先由记录作者处理。');
  const photos = await table('travel_photos', {...photoScope, limit: String(GROUP_DELETE_BATCH), order: 'id'});
  const removed = [];
  for (const photo of photos) if (await deletePhoto(photo.id, user.id, {album: photo.album_id})) removed.push(photo.id);
  if (photos.length) return {done: false, removed};
  if (isCity) await write('travel_albums', 'DELETE', {city_id: 'eq.' + id, author_id: 'eq.' + user.id, select: 'id'});
  await write(type, 'DELETE', {id: 'eq.' + id, author_id: 'eq.' + user.id, select: 'id'});
  return {done: true};
}

const reads = {
  async overview(params, {access_token: token}) {
    const rows = await table('rpc/love_travel_cities', {limit: '101', offset: String(pageNumber(params.get('offset')))}, {token});
    return {cities: rows.slice(0, 100), more: rows.length > 100};
  },
  async city(params, {access_token: token}) {
    const id = identifier(params.get('city'));
    const [city, albums] = await Promise.all([
      cityRecord(id, token), rpc('love_travel_albums', {city: id}, token)
    ]);
    return {city, albums};
  },
  async photos(params, {access_token: token}) {
    const rows = await rpc('love_travel_photos', {
      city: identifier(params.get('city')), newest: params.get('order') !== 'oldest', page_offset: pageNumber(params.get('offset'))
    }, token);
    return {photos: rows.slice(0, 36), more: rows.length > 36};
  },
  async storage() {
    const [usage] = await rpc('love_travel_storage_usage', {});
    return usage;
  },
  async recovery(params, {user, access_token: token}) {
    return table('travel_photos', {
      author_id: 'eq.' + user.id, state: 'neq.ready', select: 'id,bytes,state,created_at,travel_albums(travel_date,travel_cities(name))',
      order: 'created_at.desc', limit: '100', offset: String(pageNumber(params.get('offset')))
    }, {token});
  }
};

const writes = {
  'save-city': saveCity, 'reserve-photo': reservePhoto, 'finalize-photo': finalizePhoto, 'edit-photo': editPhoto, 'cover-photo': coverPhoto,
  async 'delete-photo'(body, {user}) {
    if (body.confirm !== true) throw inputError('请先确认删除。');
    await deletePhoto(identifier(body.id), user.id);
    return {done: true};
  },
  'delete-album': (body, session) => deleteGroup(body, session, false),
  'delete-city': (body, session) => deleteGroup(body, session, true)
};

export default async function travelHandler(req, res) {
  privateResponse(res);
  try {
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new ApiError(403, '请求来源验证失败。', 'CSRF_REJECTED');
    const params = new URL(req.url, 'https://local.invalid').searchParams;
    const action = params.get('action');
    if (params.getAll('action').length !== 1) throw inputError();
    const routes = req.method === 'GET' ? reads : req.method === 'POST' ? writes : {};
    if (!Object.hasOwn(routes, action)) throw new ApiError(405, '此旅行操作不支持。', 'TRAVEL_METHOD');
    if (req.method === 'POST') {
      csrf(req);
      requirePreviewWriteTarget();
      if (!String(req.headers['content-type'] || '').startsWith('application/json') || !req.body ||
          typeof req.body !== 'object' || Array.isArray(req.body) || Buffer.byteLength(JSON.stringify(req.body)) > 10000) throw inputError();
    }
    const session = await authenticate(req, res);
    const result = await routes[action](req.method === 'GET' ? params : req.body, session);
    return res.status(200).json(result);
  } catch (error) {
    return failure(res, error);
  }
}
