"""Build local travel assets from Natural Earth land, GeoNames cities15000 and admin1.

Usage: python3 scripts/import-travel-data.py land.geojson cities15000.zip admin1CodesASCII.txt
"""
import json
import re
import sys
from pathlib import Path
from zipfile import ZipFile

OUT = Path('assets/travel')
HAN = re.compile(r'^[\u3400-\u9fff· ]{2,40}$')
# Regional nicknames, old place names and districts are search aliases.
CANONICAL = {1815286: '成都', 1815251: '江阴', 1886762: '舟山', 7283386: '常熟', 1808956: '长治', 1816269: '百色', 1813253: '丽江', 1815577: '长沙', 1809461: '贵阳', 1806776: '惠州', 2038180: '长春'}
COMMON = {
    'Beijing': '北京', 'Shanghai': '上海', 'Guangzhou': '广州', 'Shenzhen': '深圳',
    'Hong Kong': '香港', 'Macao': '澳门', 'Taipei': '台北', 'Chongqing': '重庆',
    'Tokyo': '东京', 'Kyoto': '京都', 'Osaka': '大阪', 'Seoul': '首尔',
    'Singapore': '新加坡', 'Bangkok': '曼谷', 'Kuala Lumpur': '吉隆坡',
    'New York City': '纽约', 'London': '伦敦', 'Paris': '巴黎', 'Rome': '罗马',
    'Los Angeles': '洛杉矶', 'San Francisco': '旧金山', 'Sydney': '悉尼',
    'Vancouver': '温哥华', 'Amsterdam': '阿姆斯特丹', 'Barcelona': '巴塞罗那',
    'Berlin': '柏林', 'Dubai': '迪拜', 'Istanbul': '伊斯坦布尔',
}


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')


def city_rows(archive, region_file):
    regions = dict(line.split('\t')[:2] for line in region_file.read_text(encoding='utf-8').splitlines() if '\t' in line)
    with ZipFile(archive) as source:
        lines = source.read('cities15000.txt').decode().splitlines()
    rows = []
    for line in lines:
        row = line.split('\t')
        identifier, name, ascii_name, names, latitude, longitude, _, category, country = row[:9]
        population = int(row[14])
        capital = category in {'PPLC', 'PPLA'}
        mainland = country in {'CN', 'HK', 'MO', 'TW'}
        if category in {'PPLX', 'PPLH', 'PPLQ', 'PPLL'}:
            continue
        if not (capital or population >= 100000 or (mainland and category == 'PPLA2') or name in COMMON):
            continue
        aliases = list(dict.fromkeys(alias.strip() for alias in names.split(',') if HAN.fullmatch(alias.strip())))
        # Administrative suffixes stay searchable as aliases.
        chinese = COMMON.get(name) or next((alias for alias in aliases if not alias.endswith(('市', '区', '區'))), '')
        if not chinese and aliases:
            chinese = aliases[0]
        if country == 'CN' and chinese.endswith('市') and len(chinese) > 2:
            chinese = chinese[:-1]
        if int(identifier) in CANONICAL:
            aliases = list(dict.fromkeys([chinese, *aliases]))
            chinese = CANONICAL[int(identifier)]
        aliases = [alias for alias in aliases if alias and alias != chinese][:12]
        if ascii_name and name != ascii_name:
            aliases.append(name)
        region = regions.get(f'{country}.{row[10]}', '')
        rows.append([int(identifier), chinese, ascii_name or name, country, region,
                     round(float(longitude), 5), round(float(latitude), 5), aliases, population])
    return sorted(rows, key=lambda row: (-row[-1], row[0]))


if __name__ == '__main__':
    land_path, cities_path, admin_path = map(Path, sys.argv[1:])
    OUT.mkdir(parents=True, exist_ok=True)
    land = json.loads(land_path.read_text(encoding='utf-8'))
    for index, feature in enumerate(land['features']):
        feature['properties'] = {'name': f'Land {index + 1}'}
    write(OUT / 'world-land.geojson', land)
    write(OUT / 'cities.json', city_rows(cities_path, admin_path))
