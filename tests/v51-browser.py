"""Use the compiled site and a synthetic same-origin API. No requests leave Playwright."""
import os, asyncio, time, uuid, shutil, collections
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.async_api import async_playwright
SITE='https://local.invalid'
def unique(): return str(uuid.uuid4())
user=unique()
profile={'id':user,'role':'pengpeng','display_name':'测试'}
daily=[dict(id=unique(),author_id=user,created_at=f'2026-12-01T05:{59-i}:00Z',content='本地日常') for i in range(20)]
city=dict(id=unique(),name='上海',country_code='CN',author_id=user,region='Shanghai',latitude=31,longitude=121,photo_count=1)
album=unique()
photo=dict(id=unique(),album_id=album,author_id=user,travel_date='2026-11-25',description='仅用于本地测试')
async def sample(browser,pathname,delayed=False,mobile=True,broken=False,guest=False):
    page=await browser.new_page(viewport={'width':390,'height':844} if mobile else {'width':1360,'height':920},is_mobile=mobile,has_touch=mobile,service_workers='block')
    page.set_default_timeout(10000)
    calls=collections.Counter()
    resources=[]
    errors=[]
    page.on('pageerror',lambda err:errors.append(str(err)))
    await page.add_init_script("""{
    const original=window.setInterval;
    window.setInterval=(callback,ms,...args)=>{if(ms===30000){window.runTick=callback;return 0}return original.call(window,callback,ms,...args)};
    }""")
    async def mock(route):
        url=urlsplit(route.request.url)
        p=url.path
        if url.hostname!='local.invalid':
            return await route.abort()
        query=parse_qs(url.query)
        if p.startswith('/api/'):
            if p=='/api/session':
                data={'user':None} if guest else {'access_token':'test','user':{'id':user},'profile':profile,'expires_at':time.time()+3600}
            elif p=='/api/data':
                resource=query['resource'][0]
                calls[resource]+=1
                if 'daily_comments(' in query.get('select',[''])[0]:
                    assert query['daily_comments.limit']==['21']
                    data=[{'id':r['id'],'daily_comments':[]} for r in daily]
                else:
                    data=daily if resource=='daily_checkins' else []
            elif p=='/api/site':
                if query['asset']==['cover']: return await route.fulfill(status=204)
                data={'text':'仅用于隔离测试'}
            elif p=='/api/storage-upload':
                data=[]
            elif p=='/api/travel':
                action=query['action'][0]
                calls['travel/'+action]+=1
                data={'overview':{'cities':[city],'more':False},'city':{'city':city,'albums':[]},'photos':{'photos':[photo],'more':False}}[action]
            elif p=='/api/photo-meta':
                return await route.fulfill(json={'results':[None]})
            else: return await route.abort()
            return await route.fulfill(json=data)
        if p in ['/','/travel']: p='/index.html'
        if p=='/assets/media.js' and broken: return await route.abort()
        if p=='/assets/media.js' and delayed: await asyncio.sleep(0.85)
        file=Path('dist') / p[1:]
        if not file.is_file() or not file.resolve().is_relative_to(Path('dist').resolve()): return await route.abort()
        resources.append(p)
        return await route.fulfill(path=file)
    await page.route('**/*',mock)
    await page.goto(SITE+pathname)
    if pathname=='/letter.html':
        assert await page.locator('#content').text_content()==''
        await page.fill('#pwd','synthetic')
        await page.click('#openBtn')
        await page.click('#env')
        assert await page.locator('#content').text_content()=='仅用于隔离测试'
        await page.evaluate("window.dispatchEvent(new StorageEvent('storage',{key:'love-session-event',newValue:'logout:test'}))")
        assert await page.locator('#content').text_content()==''
        assert await page.locator('#login').is_visible() and not errors, errors
        await page.close()
        print('letter closes and clears content on sign-out')
        return
    if broken or guest:
        if guest:
            await page.get_by_text('选择你的名字，回到我们的小日常。').wait_for()
        await page.locator('#retryClient' if broken else '#roleChoices').wait_for()
        assert await page.locator('#privateApp').is_hidden()
        assert not calls and not errors,(calls,errors)
        assert not [r for r in resources if '/travel/' in r]
        print('startup',pathname,'failed asset' if broken else 'guest','private calls',sum(calls.values()))
        await page.close()
        return
    await page.locator('#travelMap canvas' if pathname=='/travel' else '[data-comment-form] textarea').first.wait_for()
    await page.wait_for_timeout(550)
    assert not errors,errors
    if pathname=='/travel':
        assert await page.locator('#travelPage').is_visible()
        assert await page.locator('#travelMap canvas').count()==1
        assert '/assets/travel/cities.json' not in resources
        await page.locator('[data-action="add-city"]').click()
        await page.locator('#travelCitySearch').fill('成都')
        await page.locator('#travelCityResults button').first.wait_for()
        assert (await page.locator('#travelCityResults button').first.inner_text()).startswith('成都 / Chengdu')
        await page.locator('#travelCityResults button').first.click()
        assert await page.locator('#travelCityForm input[name=name]').input_value()=='成都'
        await page.locator('#travelCityDialog [data-close]').click()
    else:
        assert not [r for r in resources if '/travel/' in r]
    print('initial',pathname,'delayed assets/media.js',delayed,'travel visible',await page.locator('#travelPage').is_visible(),'map canvas',await page.locator('#travelMap canvas').count(),'errors',errors,'travel resources',len([r for r in resources if '/travel/' in r]))
    if not delayed:
        if pathname=='/':
            await page.locator('[data-comment-form] textarea').first.fill('想写的留言')
        else:
            await page.locator('.travel-city-card').first.click()
            await page.locator('.travel-photo-card .photo-retry').first.wait_for()
            assert await page.locator('.travel-photo-card .photo-retry').count()==1
            print('thumbnail error state, retry count, hidden',await page.locator('.travel-photo-view img').first.evaluate("""img=>[img.dataset.photoState,document.querySelectorAll('.travel-photo-card .photo-retry').length,getComputedStyle(img).visibility]"""))
        for i in [1,2]:
            calls.clear()
            await page.evaluate('runTick()')
            await page.wait_for_timeout(450)
            assert sum(calls.values())==(0 if pathname=='/travel' else 5),dict(calls)
            print('tick',i,sum(calls.values()),dict(calls))
        if pathname=='/':
            assert await page.locator('[data-comment-form] textarea').first.input_value()=='想写的留言'
            print('comment draft kept',bool(await page.locator('[data-comment-form] textarea').first.input_value()))
    assert not errors,errors
    await page.close()
async def run():
    async with async_playwright() as p:
        browser=await p.chromium.launch(executable_path=None if os.getenv('GITHUB_ACTIONS') else shutil.which('chromium'),headless=True)
        try:
            await sample(browser,'/letter.html')
            await sample(browser,'/travel',broken=True)
            await sample(browser,'/travel',guest=True)
            await sample(browser,'/')
            await sample(browser,'/',True)
            await sample(browser,'/travel')
            await sample(browser,'/travel',True)
            await sample(browser,'/travel',False,False)
        finally: await browser.close()
asyncio.run(run())
