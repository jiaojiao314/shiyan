"""Run with python3 test_v4_reader.py (requires Playwright Chromium)."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import wave
from playwright.sync_api import expect, sync_playwright


def run(page, base, issue, article, audio):
    page.set_default_timeout(5000)
    errors = []
    page.add_init_script('''addEventListener("unhandledrejection", () => console.error("reader:unhandled"))''')
    page.on('console', lambda m: errors.append(m.text) if m.text == 'reader:unhandled' else None)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('response', lambda r: errors.append(r.status) if r.status >= 400 else None)

    def visit(path, selector):
        page.goto(base + path)
        page.locator(selector).first.wait_for()

    def mark(quote):
        rows = page.request.get(base + '/state').json()['marks']
        return next(m for m in rows if m['quote'] == quote)

    def home_link(quote):
        visit('/', '#changes .issue')
        return page.locator('#changes a').filter(has_text=quote)

    for side, quote in [('支持', '正向样本'), ('反证', '相反样本'), ('背景', '基准样本')]:
        link = home_link(quote)
        assert link.inner_text().startswith(side + ' · ')
        link.tap()
        assert page.locator('.copy mark').inner_text() == quote
        expect(page.locator('.copy mark')).to_be_in_viewport()
        assert page.locator('#anchorRecovery').is_hidden()
    for quote, target in [('已撤回', '.ev-health-warn'), ('待补件', '#supply')]:
        link = home_link(quote)
        assert '原件缺失' in link.inner_text() and '#note-' not in link.get_attribute('href')
        link.tap()
        page.locator(target).first.wait_for()
        assert page.url.endswith('#supply' if quote == '待补件' else '#' + mark(quote)['issue'])
    print('Home: pro/con/context highlighted, withdrawn → issue warning, pending → supply')

    for old, new, start, status in [
        ('旧段甲', '缩进段落', 4, 'revision_changed'),
        ('旧段乙', '普通段落', 0, 'revision_changed'),
        ('旧段丙', '修复段落', 2, 'anchor_broken'),
    ]:
        before = mark(old)
        assert before['anchor_health']['status'] == status
        home_link(old).tap()
        page.get_by_text('手动重新定位', exact=True).tap()
        line = page.locator('.copy .line').first
        raw = line.text_content()
        with page.expect_response(lambda r: r.url.endswith('/record') and
                                  r.request.post_data_json['action'] == 'relocate_anchor') as saved:
            line.tap()
        assert saved.value.ok
        expect(line.locator('mark')).to_have_text(new)
        current = mark(new)
        assert current['anchor_health']['status'] == 'valid'
        assert current['revision'] == before['anchor_health']['current_revision_id']
        assert current['start'] == start and raw[start:current['stop']] == new
        history = json.loads(current['previous_anchor_json'])
        assert len(history) == 1 and history[0]['revision_id'] == before['revision']
        assert history[0]['quote'] == old
        print(old, saved.value.status, start, current['stop'], 'valid, previous anchor retained')

    visit('/issues.html', '#issues .issue')
    assert page.locator('#issues a a').count() == 0
    card = page.locator('#issues .issue').filter(has_text='三类证据')
    title = card.locator('h2 a')
    title.focus()
    chips = card.locator('a.trigger-chip').all()
    assert len(chips) == 3
    for chip in chips:
        page.keyboard.press('Tab')
        assert chip.evaluate('e=>e===document.activeElement && e.matches(":focus-visible")')
    page.keyboard.press('Enter')
    assert page.locator('.copy mark').inner_text() == '基准样本'
    visit('/issues.html', '#issues .issue')
    title.focus()
    page.keyboard.press('Enter')
    page.locator('.evidence-pair').wait_for()
    assert page.url.endswith('#'+issue)
    print('Keyboard: independent issue and evidence links')

    for path, selector, targets in [
        ('/issues.html#'+issue, '.ev-col', '.ev-actions a, .issue-hero a, .issue-hero button, a.trigger-chip'),
        ('/issues.html', '#issues .issue', '#issues .issue a'),
        ('/', '#changes .issue', '#changes .issue a'),
        ('/archive.html', '.meta-sep', '.result-card h2 a, .switch a'),
    ]:
        visit(path, selector)
        for width in (390, 580, 719, 720, 768, 800, 1280):
            page.set_viewport_size({'width': width, 'height': 900})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            sizes = page.locator(targets).evaluate_all('''els=>els.filter(e=>e.getClientRects().length)
                .map(e=>{const r=e.getBoundingClientRect();return Math.min(r.width,r.height)})''')
            assert min(sizes) >= 44, (selector, width, sizes)
            if selector == '.ev-col':
                pro, con = [col.bounding_box() for col in page.locator(selector).all()]
                assert abs(pro['width']-con['width']) < 1
                assert (pro['y'] == con['y']) == (width >= 720)
                assert page.locator('.context-evidence .ev-card').bounding_box()['y'] >= con['y']+con['height']
                print(width, round(pro['width'], 2), round(con['width'], 2), 'min target', min(sizes))
            elif selector == '.meta-sep':
                assert page.locator(selector).evaluate_all('''els=>els.every(e=>
                    e.ariaHidden==='true' && getComputedStyle(e).color==='rgb(74, 91, 83)' &&
                    getComputedStyle(document.body).backgroundColor==='rgb(250, 249, 245)')''')

    def check_target(block):
        target = page.locator(f'.copy section[data-block="{block}"]')
        expect(target).to_be_in_viewport(ratio=0.95)
        assert target.evaluate('''el=>{
            const r=el.getBoundingClientRect()
            return scrollY > innerHeight && Math.abs((r.top+r.bottom-innerHeight)/2) < 32
        }''')
        assert page.evaluate("typeof document.querySelector('#readState')?.onclick === 'function'")
        assert not errors, errors
        return target

    article_url = '/' + article + '.html'
    visit(article_url, '#readState')
    check_target('para23')  # No hash restores the saved position.
    visit('/', '#resume .resume-actions a')
    resume = page.locator('#resume .resume-actions a')
    expect(resume).to_have_attribute('href', article_url + '#block-para23')
    resume.click()
    check_target('para23')

    page.goto('about:blank')  # Force a fresh initialization, not just hashchange.
    visit(article_url + '#block-b1', '#readState')
    check_target('b1')
    button = page.locator('#readState')
    for pressed in ['true', 'false']:
        button.click()
        expect(button).to_have_attribute('aria-pressed', pressed)

    # The reader ignores initial scrolling for 650 ms before tracking user progress.
    page.wait_for_timeout(700)
    with page.expect_response(lambda r: r.url.endswith('/record') and
                              r.request.post_data_json.get('block') == 'para18') as progress:
        page.locator('section[data-block="para18"]').evaluate(
            'e=>scrollBy(0,e.getBoundingClientRect().top - innerHeight/4 + 5)')
    assert progress.value.ok and progress.value.request.post_data_json['action'] == 'progress'
    state = page.request.get(base + '/state').json()
    assert any(p['revision'] == article and p['block'] == 'para18' for p in state['progress'])

    visit('/search.html?q=定位关键词', '.hit-best')
    page.locator('.hit-best').click()
    expect(check_target('b1').locator('mark.search-hit')).to_have_text('定位关键词')
    page.goto(base + article_url + '#block-missing', wait_until='networkidle')
    assert page.evaluate("typeof document.querySelector('#readState')?.onclick === 'function'")
    assert page.evaluate('scrollY === 0')
    assert not page.locator('.copy mark').count()
    visit('/' + audio + '.html#block-b1', '#readState')
    cue = check_target('b1')
    cue.locator('.jump').click()
    expect(cue).to_have_class('playing')
    assert page.locator('audio').evaluate('e=>e.currentTime >= 12 && e.currentTime < 13')
    assert not errors, errors
    print('Navigation: saved position, resume, direct hash, read toggle, progress, search, stale hash, timed cue')
    print('No page errors, unhandled rejections or HTTP errors')
    print('Seven widths: no overflow, touch targets >=44, decorative dots hidden and darkened')


if __name__ == '__main__':
    # Keep both HOME and SHIYAN_HOME in fresh, real 0700 directories.
    parent = Path(tempfile.mkdtemp(prefix='shiyan-browser-home-', dir=os.path.realpath(tempfile.gettempdir())))
    parent.chmod(0o700)
    root_path = Path(tempfile.mkdtemp(prefix='browser-', dir=parent))
    root_path.chmod(0o700)
    try:
        env = dict(os.environ, HOME=str(parent), SHIYAN_USER_HOME=str(parent),
                   SHIYAN_HOME=str(root_path), SHIYAN_GUARD='/usr/bin/true')
        with subprocess.Popen(['node','fixture_v4_reader.mjs'], cwd=Path(__file__).parent,
                              env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as server:
            try:
                fixture = json.loads(server.stdout.readline())
                original = root_path / 'reader' / fixture.pop('original')
                original.parent.mkdir(exist_ok=True)
                with wave.open(str(original), 'wb') as wav:
                    wav.setparams((1, 1, 8000, 0, 'NONE', ''))
                    wav.writeframes(bytes([128]) * 8000 * 36)
                with sync_playwright() as pw:
                    browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM'))
                    print('Chromium', browser.version)
                    run(browser.new_page(has_touch=True), **fixture)
                    browser.close()
            finally:
                server.stdin.close()
    finally:
        import shutil
        shutil.rmtree(parent, ignore_errors=True)
