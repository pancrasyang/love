import {init, registerMap, use} from 'echarts/core';
import {GeoComponent} from 'echarts/components';
import {CanvasRenderer} from 'echarts/renderers';
import {photograph} from './view.js';

use([GeoComponent, CanvasRenderer]);
const MAP = 'travel-world-land';
const GEO = {geoIndex: 0};
const MIN_ZOOM = 1;
const MAX_ZOOM = 100;
let world;

function loadWorld() {
  world ||= fetch('/assets/travel/world-land.geojson').then(async response => {
    if (!response.ok) throw Error('底图无法加载');
    const data = await response.json();
    registerMap(MAP, {geoJSON: data});
  }).catch(error => {
    world = null;
    throw error;
  });
  return world;
}

function groupsFor(points, radius) {
  const buckets = new Map(), groups = [];
  const key = (x, y) => x + ':' + y;
  for (const point of points) {
    const x = Math.floor(point.x / radius), y = Math.floor(point.y / radius);
    let match, distance = radius;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const candidate of buckets.get(key(x + dx, y + dy)) || []) {
          const delta = Math.hypot(candidate.x - point.x, candidate.y - point.y);
          if (delta < distance) { match = candidate; distance = delta; }
        }
      }
    }
    if (match) { match.cities.push(point.city); continue; }
    const group = {x: point.x, y: point.y, cities: [point.city]};
    groups.push(group);
    const cell = key(x, y);
    if (!buckets.has(cell)) buckets.set(cell, []);
    buckets.get(cell).push(group);
  }
  return groups;
}

function markerFor(cities, selectCity, selectGroup) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'travel-marker';
  if (cities.length > 1) {
    button.classList.add('travel-marker-cluster');
    button.textContent = String(cities.length);
    button.setAttribute('aria-label', `查看附近 ${cities.length} 座城市`);
    button.onclick = () => selectGroup(cities);
    return button;
  }
  const [city] = cities;
  button.setAttribute('aria-label', `打开${city.name}相册`);
  button.title = city.name;
  const face = document.createElement('span');
  face.className = 'travel-marker-face';
  const pin = document.createElement('span');
  pin.className = 'travel-marker-pin';
  pin.setAttribute('aria-hidden', 'true');
  face.append(pin);
  if (city.cover_photo_id) face.append(photograph(city.cover_photo_id, {strict: true}));
  const label = document.createElement('span');
  label.className = 'travel-marker-label';
  label.textContent = city.name;
  button.append(face, label);
  button.onclick = () => selectCity(city.id);
  return button;
}

export async function createWorldMap({surface, overlay, onCity, onCluster, onMarkerChange, signal}) {
  await loadWorld();
  if (signal.aborted) return null;
  const chart = init(surface, null, {renderer: 'canvas'});
  const markers = new Map();
  let cities = [], selected = null, frame = 0, hydrateTimer = 0, disposed = false;
  const fitSize = () => Math.max(1, Math.min(surface.clientWidth * .96, surface.clientHeight * 1.84));
  chart.setOption({
    animation: false,
    geo: {
      map: MAP, roam: true, zoom: MIN_ZOOM, scaleLimit: {min: MIN_ZOOM, max: MAX_ZOOM},
      boundingCoords: [[-180, 90], [180, -90]], layoutCenter: ['50%', '50%'], layoutSize: fitSize(),
      aspectScale: 1, itemStyle: {areaColor: '#e7ddd4', borderColor: '#f4ede6', borderWidth: .6},
      emphasis: {disabled: true}, selectedMode: false, tooltip: {show: false}
    }
  });

  const zoom = () => chart.getOption().geo[0].zoom;
  function viewport(center, scale) {
    if (disposed) return;
    chart.setOption({geo: {center, zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale))}});
    redraw();
  }
  function clusterClick(group) {
    if (zoom() >= MAX_ZOOM - .01) { onCluster(group); return; }
    const lng = group.reduce((total, city) => total + city.longitude, 0) / group.length;
    const lat = group.reduce((total, city) => total + city.latitude, 0) / group.length;
    viewport([lng, lat], Math.max(2.5, zoom() * 2.25));
  }
  function paint() {
    frame = 0;
    if (disposed) return;
    const scale = zoom(), width = chart.getWidth(), height = chart.getHeight();
    const points = [];
    for (const city of cities) {
      const [x, y] = chart.convertToPixel(GEO, [city.longitude, city.latitude]) || [];
      if (x >= -16 && y >= -16 && x <= width + 16 && y <= height + 16) points.push({city, x, y});
    }
    overlay.classList.toggle('travel-map-labels', scale >= 2.5);
    const next = new Set();
    let changed = false;
    const featured = scale >= 5 && points.find(point => point.city.id === selected);
    const groups = groupsFor(points.filter(point => point !== featured), scale < 2.5 ? 56 : 34);
    if (featured) groups.push({...featured, cities: [featured.city]});
    for (const point of groups) {
      const {cities: group, x, y} = point;
      const [city] = group;
      const key = group.length === 1 ? [city.id, city.cover_photo_id, city.name].join('|') : group.map(item => item.id).join(',');
      next.add(key);
      let marker = markers.get(key);
      if (!marker) {
        marker = markerFor(group, onCity, clusterClick);
        markers.set(key, marker);
        overlay.append(marker);
        changed = true;
      }
      marker.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
      marker.classList.toggle('travel-marker-selected', group.some(item => item.id === selected));
    }
    for (const [key, marker] of markers) {
      if (next.has(key)) continue;
      marker.remove();
      markers.delete(key);
      changed = true;
    }
    if (changed) {
      clearTimeout(hydrateTimer);
      hydrateTimer = setTimeout(onMarkerChange, 100);
    }
  }
  function redraw() {
    if (!frame && !disposed) frame = requestAnimationFrame(paint);
  }
  chart.on('georoam', redraw);
  const resize = new ResizeObserver(() => {
    chart.resize();
    chart.setOption({geo: {layoutSize: fitSize()}});
    redraw();
  });
  resize.observe(surface);
  return {
    setCities(rows) { cities = rows; redraw(); },
    select(id) { selected = id; redraw(); },
    focus(city) { viewport([city.longitude, city.latitude], Math.max(5, zoom())); },
    reset() { viewport([0, 0], 1); },
    zoomBy(multiplier) {
      viewport(chart.convertFromPixel(GEO, [chart.getWidth() / 2, chart.getHeight() / 2]), zoom() * multiplier);
    },
    dispose() {
      disposed = true;
      resize.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(hydrateTimer);
      overlay.replaceChildren();
      chart.dispose();
    }
  };
}
