import { describe, expect, it } from 'vitest';
import { convertNote, type ConverterContext } from '../converter.js';

function ctx(overrides: Partial<ConverterContext> = {}): ConverterContext {
  return {
    sourcePath: 'source.md',
    resolveNoteLink: () => 'Target.md',
    resolveAttachment: () => 'Attachments/image.png',
    ...overrides,
  };
}

describe('convertNote §6 変換表', () => {
  it('[[ノート]] はプレースホルダーに変換され pendingLinks に記録される', () => {
    const result = convertNote('[[Note B]]', ctx());
    expect(result.markdown).toMatch(/⟦o2n-link-0⟧/);
    expect(result.pendingLinks).toHaveLength(1);
    expect(result.pendingLinks[0]?.targetPath).toBe('Target.md');
    expect(result.pendingLinks[0]?.displayText).toBe('Note B');
  });

  it('![[img.png|alt|300]]（alt＋幅指定）も添付として扱い、幅は捨てる（#103）', () => {
    for (const src of ['![[pic.png|300]]', '![[pic.png|alt text|300]]', '![[pic.png|300x200]]', '![[pic.png|alt|]]']) {
      const r = convertNote(src, ctx());
      expect(r.markdown).toBe('⟦o2n-file-0⟧');
      expect(r.pendingFiles[0]?.targetPath).toBe('Attachments/image.png');
    }
  });

  it('[[ノート|表示|名]] の複数パイプは表示名にまとめ、表内の [[T\\|alias]] はエスケープを除く', () => {
    expect(convertNote('[[Note B|表示|名]]', ctx()).pendingLinks[0]?.displayText).toBe('表示|名');
    const r = convertNote('| [[Note B\\|alias]] |', ctx());
    expect(r.markdown).toBe('| ⟦o2n-link-0⟧ |');
    expect(r.pendingLinks[0]?.displayText).toBe('alias');
    expect(convertNote('[[Note B\\|]]', ctx()).pendingLinks[0]?.displayText).toBe('Note B');
  });

  it('[[ノート｜表示名]] は表示名を保持する', () => {
    const result = convertNote('[[Note B|表示名]]', ctx());
    expect(result.pendingLinks[0]?.displayText).toBe('表示名');
  });

  it('[[ノート#見出し]] は見出しを pendingLink に持たせる（Pass2 で解決、#143）', () => {
    const result = convertNote('[[Note B#見出し1]]', ctx());
    expect(result.pendingLinks[0]?.displayText).toBe('Note B > 見出し1');
    // 見出しは Pass2 で見出しブロックへのリンクにする（#143）。変換時点では降格を報告しない
    expect(result.pendingLinks[0]).toMatchObject({ heading: '見出し1', mentionable: false });
    expect(result.entries.some((e) => e.category === 'downgraded')).toBe(false);
  });

  it('[[ノート#^ブロックID]] はページ先頭リンクに降格しレポートされる', () => {
    const result = convertNote('[[Note B#^block1]]', ctx());
    expect(result.entries.some((e) => e.category === 'downgraded' && e.message.includes('ブロック参照'))).toBe(true);
  });

  it('![[image.png]] は添付プレースホルダーになる', () => {
    const result = convertNote('![[image.png]]', ctx());
    expect(result.markdown).toMatch(/⟦o2n-file-0⟧/);
    expect(result.pendingFiles).toHaveLength(1);
  });

  it('![[document.pdf]] は添付プレースホルダーになる', () => {
    const result = convertNote('![[document.pdf]]', ctx({ resolveAttachment: () => 'Attachments/document.pdf' }));
    expect(result.pendingFiles[0]?.targetPath).toBe('Attachments/document.pdf');
  });

  it('![[ノート]]（ノート埋め込み）はプレーンなリンクに降格する（calloutは使わない、ブロック要素がインラインに出ると壊れるため）', () => {
    const result = convertNote('![[Note B]]', ctx());
    expect(result.markdown).not.toContain('<callout');
    expect(result.pendingLinks[0]?.displayText).toBe('埋め込み: Note B');
    expect(result.entries.some((e) => e.message.includes('ノート埋め込み'))).toBe(true);
  });

  it('未解決の[[ノート]]は元表記のフォールバックを持つ', () => {
    const result = convertNote('[[Missing Note]]', ctx({ resolveNoteLink: () => null }));
    expect(result.pendingLinks[0]?.fallbackText).toBe('[[Missing Note]]');
    expect(result.entries.some((e) => e.category === 'unresolved_link')).toBe(true);
  });

  it('callout(note)を変換する', () => {
    const result = convertNote('> [!note] タイトル\n> 本文行', ctx());
    expect(result.markdown).toBe('<callout icon="💡" color="blue_bg">**タイトル**<br>本文行</callout>');
  });

  it.each([
    ['note', '💡', 'blue_bg'],
    ['abstract', '📋', 'blue_bg'],
    ['summary', '📋', 'blue_bg'],
    ['tldr', '📋', 'blue_bg'],
    ['info', 'ℹ️', 'gray_bg'],
    ['todo', '☑️', 'blue_bg'],
    ['tip', '🔥', 'green_bg'],
    ['hint', '🔥', 'green_bg'],
    ['important', '🔥', 'green_bg'],
    ['success', '✅', 'green_bg'],
    ['check', '✅', 'green_bg'],
    ['done', '✅', 'green_bg'],
    ['question', '❓', 'yellow_bg'],
    ['help', '❓', 'yellow_bg'],
    ['faq', '❓', 'yellow_bg'],
    ['warning', '⚠️', 'orange_bg'],
    ['caution', '⚠️', 'orange_bg'],
    ['attention', '⚠️', 'orange_bg'],
    ['failure', '❌', 'red_bg'],
    ['fail', '❌', 'red_bg'],
    ['missing', '❌', 'red_bg'],
    ['danger', '⚡', 'red_bg'],
    ['error', '⚡', 'red_bg'],
    ['bug', '🐛', 'red_bg'],
    ['example', '📝', 'purple_bg'],
    ['quote', '💬', 'gray_bg'],
    ['cite', '💬', 'gray_bg'],
  ])('callout(%s) は Obsidian 公式の全種別・別名に対応し、downgraded にならない', (type, icon, color) => {
    const result = convertNote(`> [!${type}] T\n> b`, ctx());
    expect(result.markdown).toContain(`icon="${icon}" color="${color}"`);
    expect(result.entries.some((e) => e.message.includes('未知のcallout種別'))).toBe(false);
  });

  it('callout 種別は大文字小文字を区別しない', () => {
    expect(convertNote('> [!WARNING] T\n> b', ctx()).markdown).toContain('icon="⚠️" color="orange_bg"');
    expect(convertNote('> [!Tip] T\n> b', ctx()).markdown).toContain('icon="🔥" color="green_bg"');
  });

  it('タイトル省略時は種別名（先頭大文字）がタイトルになる', () => {
    expect(convertNote('> [!faq]\n> b', ctx()).markdown).toContain('**Faq**<br>b');
  });

  it('折りたたみ callout（[!type]-）は Notion のトグル（markdown v2 の <toggle>）に変換され、本文は callout として保持される', () => {
    const result = convertNote('> [!note]- 折りたたみ\n> 本文1\n> 本文2', ctx());
    expect(result.markdown).toBe(
      '<toggle>\n**折りたたみ**\n\n<callout icon="💡" color="blue_bg">本文1<br>本文2</callout>\n</toggle>',
    );
    expect(result.entries.some((e) => e.category === 'downgraded')).toBe(false);
  });

  it('折りたたみ callout の本文が無い場合は summary のみのトグルになる', () => {
    expect(convertNote('> [!note]- タイトルだけ', ctx()).markdown).toBe('<toggle>\n**タイトルだけ**\n</toggle>');
  });

  it('既定で開く callout（[!type]+）は通常の callout のまま', () => {
    expect(convertNote('> [!note]+ 開いている\n> 本文', ctx()).markdown).toBe('<callout icon="💡" color="blue_bg">**開いている**<br>本文</callout>');
  });

  it('折りたたみ callout の前後の行は影響を受けない', () => {
    const result = convertNote('前\n> [!warning]- W\n> b\n後', ctx());
    expect(result.markdown).toBe('前\n<toggle>\n**W**\n\n<callout icon="⚠️" color="orange_bg">b</callout>\n</toggle>\n後');
  });

  it('h5/h6 は h4 に正規化され、1ノート1件の downgraded として報告される（#73）', () => {
    const result = convertNote('# h1\n\n#### h4\n\n##### h5\n\n###### h6\n\n#######not heading\n', ctx());
    expect(result.markdown).toBe('# h1\n\n#### h4\n\n#### h5\n\n#### h6\n\n#######not heading\n');
    const downgraded = result.entries.filter((e) => e.category === 'downgraded' && e.message.includes('見出しレベル5〜6'));
    expect(downgraded).toHaveLength(1);
    expect(downgraded[0]!.message).toContain('2箇所');
  });

  it('コードブロック内の ##### は見出しとして扱わない', () => {
    const result = convertNote('```\n##### not heading\n```\n', ctx());
    expect(result.markdown).toContain('##### not heading');
    expect(result.entries.some((e) => e.message.includes('見出しレベル5〜6'))).toBe(false);
  });

  it('インラインコード内の [[x]] / ==x== / %%x%% / ![[x]] は変換されない（#79）', () => {
    const result = convertNote('本文 `[[Not Link]]` と `==not highlight==` と `%%not comment%%` と `![[no.png]]`', ctx());
    expect(result.markdown).toBe('本文 `[[Not Link]]` と `==not highlight==` と `%%not comment%%` と `![[no.png]]`');
    expect(result.pendingLinks).toHaveLength(0);
    expect(result.pendingFiles).toHaveLength(0);
    expect(result.entries).toHaveLength(0);
  });

  it('インラインコードの外側は従来通り変換され、二重バッククォート内の単一バッククォートも保護される', () => {
    const result = convertNote('[[Real]] と `` `[[x]]` `` と ==hi==', ctx());
    expect(result.markdown).toBe('⟦o2n-link-0⟧ と `` `[[x]]` `` と <span color="yellow_bg">hi</span>');
    expect(result.pendingLinks).toHaveLength(1);
  });

  it('タスクの拡張状態は [ ] に正規化し元の記号を残す。[X] は [x] に、[ ]/[x] はそのまま（#79）', () => {
    const result = convertNote('- [ ] todo\n- [x] done\n- [X] DONE\n- [/] half\n  - [-] cancelled\n1. [>] forwarded\n', ctx());
    expect(result.markdown).toBe('- [ ] todo\n- [x] done\n- [x] DONE\n- [ ] (/) half\n  - [ ] (-) cancelled\n1. [ ] (>) forwarded\n');
    const d = result.entries.filter((e) => e.category === 'downgraded' && e.message.includes('タスクの拡張状態'));
    expect(d).toHaveLength(1);
    expect(d[0]!.message).toContain('3箇所');
  });

  it('行頭以外の [/] や本文中の [x] は触らない', () => {
    const result = convertNote('文中の [/] は記号\n- 通常 [x] 項目\n', ctx());
    expect(result.markdown).toBe('文中の [/] は記号\n- 通常 [x] 項目\n');
    expect(result.entries).toHaveLength(0);
  });

  it('未知のcallout種別はデフォルト(ℹ️/gray)に変換されレポートされる', () => {
    const result = convertNote('> [!custom] T\n> b', ctx());
    expect(result.markdown).toContain('icon="ℹ️" color="gray_bg"');
    expect(result.entries.some((e) => e.message.includes('未知のcallout種別'))).toBe(true);
  });

  it('| の後ろのメタデータ（[!info|no-icon]）は読み捨てて callout にする', () => {
    const result = convertNote('> [!info|no-icon] T\n> b', ctx());
    expect(result.markdown).toBe('<callout icon="ℹ️" color="gray_bg">**T**<br>b</callout>');
    expect(result.entries).toHaveLength(0);
    expect(convertNote('> [!warning|wide]- 閉じる\n> b', ctx()).markdown).toBe(
      '<toggle>\n**閉じる**\n\n<callout icon="⚠️" color="orange_bg">b</callout>\n</toggle>',
    );
  });

  it('ハイフンを含む独自の種別（[!custom-question-type]）も callout にし、未知の種別として報告する', () => {
    const result = convertNote('> [!custom-question-type]\n> b', ctx());
    expect(result.markdown).toBe('<callout icon="ℹ️" color="gray_bg">**Custom-question-type**<br>b</callout>');
    expect(result.entries.some((e) => e.message.includes('未知のcallout種別 "custom-question-type"'))).toBe(true);
  });

  it('メタデータ付きのネストした callout も内側を callout にする', () => {
    const result = convertNote('> [!note] 外\n> > [!tip|no-icon] 内\n> > b', ctx());
    expect(result.markdown).toContain('<callout icon="🔥" color="green_bg">**内**<br>b</callout>');
    expect(result.markdown).not.toContain('[!tip');
  });

  it('[! で始まっても種別が無い・閉じない行は callout にしない', () => {
    for (const md of ['> [!] T', '> [!note T', '> [!|x] T']) {
      expect(convertNote(md, ctx()).markdown).toBe(md);
    }
  });

  it('タスクリストはそのまま', () => {
    const md = '- [ ] todo\n- [x] done';
    expect(convertNote(md, ctx()).markdown).toBe(md);
  });

  it('==ハイライト== はネイティブハイライト(span color)に変換される', () => {
    const result = convertNote('==重要==', ctx());
    expect(result.markdown).toBe('<span color="yellow_bg">重要</span>');
  });

  it.each([
    ['🔴', 'red_bg'],
    ['🟠', 'orange_bg'],
    ['🟡', 'yellow_bg'],
    ['🟢', 'green_bg'],
    ['🔵', 'blue_bg'],
    ['🟣', 'purple_bg'],
  ])('Obsidian 1.14 の色付きハイライト ==%s text== は %s になり絵文字は除かれる', (emoji, color) => {
    expect(convertNote(`==${emoji}重要==`, ctx()).markdown).toBe(`<span color="${color}">重要</span>`);
    // 絵文字と本文の間の空白1つも除く
    expect(convertNote(`==${emoji} 重要==`, ctx()).markdown).toBe(`<span color="${color}">重要</span>`);
  });

  it('先頭以外の色絵文字はそのまま本文に残る', () => {
    expect(convertNote('==重要🔴==', ctx()).markdown).toBe('<span color="yellow_bg">重要🔴</span>');
  });

  it('色絵文字だけのハイライトは変換せず元のまま残す', () => {
    expect(convertNote('==🔴==', ctx()).markdown).toBe('==🔴==');
  });

  it('1行に複数の色付きハイライトがあっても個別に変換される', () => {
    expect(convertNote('==🟢A== と ==🔵B==', ctx()).markdown).toBe('<span color="green_bg">A</span> と <span color="blue_bg">B</span>');
  });

  it('%%コメント%% は削除されレポートされる', () => {
    const result = convertNote('前%%消える%%後', ctx());
    expect(result.markdown).toBe('前後');
    expect(result.entries.some((e) => e.message.includes('コメント'))).toBe(true);
  });

  it('インラインタグ #tag はそのまま', () => {
    expect(convertNote('#important です', ctx()).markdown).toBe('#important です');
  });

  it('数式はそのまま', () => {
    const md = '$E = mc^2$ と $$x^2$$';
    expect(convertNote(md, ctx()).markdown).toBe(md);
  });

  it('mermaidコードブロックはそのまま', () => {
    const md = '```mermaid\ngraph TD\n  A --> B\n```';
    expect(convertNote(md, ctx()).markdown).toBe(md);
  });

  it('dataviewコードブロックはそのまま保持されレポートされる', () => {
    const md = '```dataview\nLIST FROM #test\n```';
    const result = convertNote(md, ctx());
    expect(result.markdown).toBe(md);
    expect(result.entries.some((e) => e.message.includes('dataview'))).toBe(true);
  });

  it('脚注は文末に展開されレポートされる', () => {
    const md = '本文[^1]です。\n\n[^1]: 脚注の内容';
    const result = convertNote(md, ctx());
    expect(result.markdown).toContain('本文 (脚注の内容)です。');
    expect(result.entries.some((e) => e.message.includes('脚注'))).toBe(true);
  });

  it('Markdownテーブルはそのまま', () => {
    const md = '| a | b |\n| --- | --- |\n| 1 | 2 |';
    expect(convertNote(md, ctx()).markdown).toBe(md);
  });

  it('HTMLタグは原則そのまま', () => {
    const md = '<iframe src="https://example.com"></iframe>';
    expect(convertNote(md, ctx()).markdown).toBe(md);
  });

  it('相対パス画像 ![alt](assets/img.png) は画像ブロック化される', () => {
    const result = convertNote('![alt](Attachments/image.png)', ctx());
    expect(result.pendingFiles).toHaveLength(1);
    expect(result.markdown).toMatch(/⟦o2n-file-0⟧/);
  });

  it('外部URL画像はそのまま（ダウンロードしない）', () => {
    const md = '![alt](https://example.com/image.png)';
    expect(convertNote(md, ctx()).markdown).toBe(md);
  });

  it('md形式内部リンク [text](note.md) はwikilinkと同じ解決フローに乗る', () => {
    const result = convertNote('[Note Bへ](Folder1/Note%20B.md)', ctx());
    expect(result.pendingLinks).toHaveLength(1);
    expect(result.pendingLinks[0]?.targetPath).toBe('Target.md');
  });

  it('⟦o2n- を含む本文はエスケープされ復元フラグが立つ', () => {
    const result = convertNote('既存の⟦o2n-something⟧テキスト', ctx());
    expect(result.needsEscapeRestore).toBe(true);
    expect(result.markdown).not.toContain('⟦o2n-something⟧');
  });

  it('通常の本文はエスケープ復元不要', () => {
    const result = convertNote('普通のテキスト', ctx());
    expect(result.needsEscapeRestore).toBe(false);
  });
});

describe('wikilink解析のReDoS耐性（セキュリティ回帰テスト）', () => {
  it(']]で閉じない[の大量反復を与えても短時間で処理を終える', () => {
    // CodeQL js/polynomial-redos 指摘の再現入力。文字クラスから `[` を除外する前は
    // 50,000反復で約10秒かかっていた（二次オーダーのバックトラック）。
    const evil = '[[' + '[["'.repeat(50_000);
    const started = Date.now();
    convertNote(evil, ctx());
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('|の大量反復を与えても短時間で処理を終える', () => {
    const evil = '[[' + 'a|'.repeat(50_000);
    const started = Date.now();
    convertNote(evil, ctx());
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('md形式リンク・画像・脚注の記法でも[の大量反復で遅延しない', () => {
    // CodeQLは未検出だったが、実測でWIKILINK_REと同種のReDoSがあった3箇所の回帰テスト。
    // MD_LINK_RE / MD_IMAGE_RE / 脚注参照は、いずれも修正前は2〜3秒かかっていた。
    const inputs = [
      '[' + '[a'.repeat(50_000),
      '![' + '![a'.repeat(50_000),
      '[^' + '[^a'.repeat(50_000),
    ];
    for (const evil of inputs) {
      const started = Date.now();
      convertNote(evil, ctx());
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });
});

describe('インラインコード/タスク正規化のReDoS耐性（#79）', () => {
  it('閉じないバッククォートや [ の大量反復でも短時間で終える', () => {
    const inputs = [
      '`'.repeat(50_000),
      '``' + 'a`'.repeat(50_000),
      '- ' + '[/'.repeat(50_000),
      ('- [/] x\n').repeat(20_000),
    ];
    for (const evil of inputs) {
      const started = Date.now();
      convertNote(evil, ctx());
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });
});

describe('閉じないリンク先・空行の大量反復への耐性（#249）', () => {
  it('![a]( や [a]( を閉じずに繰り返しても、空行が数万行続いても短時間で終える', () => {
    // 修正前は 4 万反復で画像 18 秒・リンク 3 秒、CRLF の空行 4 万行で 6 秒かかっていた（二次オーダー）
    const inputs = [
      '![a]('.repeat(50_000),
      '[a]('.repeat(50_000),
      '![a]((x)'.repeat(50_000),
      '[a](x(y'.repeat(50_000),
      '![a](' + '(x)'.repeat(50_000),
      '\n'.repeat(50_000),
      '\r\n'.repeat(50_000),
      ' \n'.repeat(50_000),
      '- \n'.repeat(50_000),
    ];
    for (const evil of inputs) {
      const started = Date.now();
      convertNote(evil, ctx());
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });

  it('括弧入りのパス img(1).png は1つのリンク先として解決される', () => {
    const seen: string[] = [];
    const resolveAttachment = (target: string) => {
      seen.push(target);
      return target === 'img(1).png' ? 'img(1).png' : null;
    };
    const r = convertNote('![図](img(1).png) と [資料](doc(final).pdf "題")', ctx({ resolveAttachment }));
    expect(r.pendingFiles.map((f) => f.targetPath)).toEqual(['img(1).png']);
    expect(seen).toContain('doc(final).pdf');
    expect(r.markdown).toContain('[資料](doc(final).pdf "題")');
  });

  it('外部 URL の括弧と、閉じ括弧の直後の文は今までどおり', () => {
    const r = convertNote('[W](https://en.wikipedia.org/wiki/Foo_(bar)) と (![a](x.png)) です', ctx());
    expect(r.markdown).toBe('[W](https://en.wikipedia.org/wiki/Foo_(bar)) と (⟦o2n-file-0⟧) です');
  });

  it('% エスケープとして読めないリンク先（100%.pdf）でも例外にならない', () => {
    const resolveAttachment = (target: string) => (target === '100%.pdf' ? 'files/100%.pdf' : null);
    const r = convertNote('[達成率](100%.pdf) と [メモ](a%zz.md)', ctx({ resolveAttachment, resolveNoteLink: () => null }));
    expect(r.pendingFiles.map((f) => f.targetPath)).toEqual(['files/100%.pdf']);
    expect(r.entries.some((e) => e.category === 'unresolved_link' && e.message.includes('a%zz.md'))).toBe(true);
  });

  it('タスクの拡張状態の正規化はインデント・番号付き・空行の後でも今までどおり', () => {
    const r = convertNote('\n\n- [/] a\n  - [X] b\n\t1. [-] c\n', ctx());
    expect(r.markdown).toBe('\n\n- [ ] (/) a\n  - [x] b\n\t1. [ ] (-) c\n');
  });

  it('記号だけの行の次の行にある [>] はタスクとして扱わない（記号と同じ行だけが対象）', () => {
    const r = convertNote('-\n[>] d\n', ctx());
    expect(r.markdown).toBe('-\n[>] d\n');
  });
});

describe('複数パイプ許容後の ReDoS 耐性（#103）', () => {
  it('パイプの大量反復でも短時間で終える', () => {
    for (const evil of ['[[a' + '|'.repeat(50_000), '![[a.png' + '|x'.repeat(30_000), '[[' + 'a|'.repeat(30_000) + ']']) {
      const started = Date.now();
      convertNote(evil, ctx());
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });
});

describe('callout 内のコードブロックとネスト（#104, #110）', () => {
  it('callout 内のコードブロックは複数行形式の callout の子として保持され、後続行も callout に残る', () => {
    const r = convertNote('> [!note] T\n> 前\n> ```js\n> const a = 1;\n>\n> const b = 2;\n> ```\n> 後\n\n外', ctx());
    expect(r.markdown).toBe(
      '<callout icon="💡" color="blue_bg">\n**T**\n前\n```js\nconst a = 1;\n\nconst b = 2;\n```\n後\n</callout>\n\n外',
    );
  });

  it('callout 内のコードブロック内の [[x]] は変換されない', () => {
    const r = convertNote('> [!note]\n> ```\n> [[Not Link]]\n> ```', ctx());
    expect(r.pendingLinks).toHaveLength(0);
    expect(r.markdown).toContain('[[Not Link]]');
  });

  it('ネストした callout は内側も callout として再帰変換される', () => {
    const r = convertNote('> [!warning] 外\n> > [!tip] 内\n> > 本文\n> 続き', ctx());
    expect(r.markdown).toBe(
      '<callout icon="⚠️" color="orange_bg">\n**外**\n<callout icon="🔥" color="green_bg">**内**<br>本文</callout>\n続き\n</callout>',
    );
  });

  it('折りたたみ callout の本文にコードがある場合も toggle 内で複数行形式になる', () => {
    const r = convertNote('> [!note]- F\n> ```\n> x\n> ```', ctx());
    expect(r.markdown).toBe('<toggle>\n**F**\n\n<callout icon="💡" color="blue_bg">\n```\nx\n```\n</callout>\n</toggle>');
  });

  it('引用ブロック内の ``` は通常のコードブロックとして扱わない（callout の外側は影響なし）', () => {
    const r = convertNote('> ```\n> [[Q]]\n> ```\n\n[[R]]', ctx());
    // 引用内の fence は fence として扱われないため [[Q]] も変換される（Obsidian の引用内コードは非対応）
    expect(r.pendingLinks.map((l) => l.displayText)).toEqual(['Q', 'R']);
  });
});

describe('コードブロックをまたぐコメント（#106）', () => {
  it('%% の中にコードブロックがあっても削除される', () => {
    const r = convertNote('前\n%%\n```\ncode\n```\n%%\n後', ctx());
    expect(r.markdown).toBe('前\n\n後');
    expect(r.entries.some((e) => e.message.includes('コメントを1件削除'))).toBe(true);
  });

  it('コードブロック内の %% は区切りにならない', () => {
    const src = '```\na %% b %% c\n```\n%%x%%';
    expect(convertNote(src, ctx()).markdown).toBe('```\na %% b %% c\n```\n');
  });

  it('閉じていない %% は削除しない', () => {
    expect(convertNote('a %% b', ctx()).markdown).toBe('a %% b');
  });

  it('~~~ フェンスと ```` の入れ子も fence として扱う', () => {
    const src = '~~~\n[[A]]\n~~~\n````md\n```\n[[B]]\n```\n````\n[[C]]';
    const r = convertNote(src, ctx());
    expect(r.pendingLinks.map((l) => l.displayText)).toEqual(['C']);
  });
});

describe('md形式リンクの取りこぼし（#109）', () => {
  it('[x](note.md#見出し) は解決され、見出しを pendingLink に持たせる（#143）', () => {
    const r = convertNote('[x](Note%20B.md#h1)', ctx());
    expect(r.markdown).toBe('⟦o2n-link-0⟧');
    expect(r.pendingLinks[0]).toMatchObject({ targetPath: 'Target.md', displayText: 'x' });
    expect(r.pendingLinks[0]?.heading).toBe('h1');
    expect(r.entries.some((e) => e.category === 'downgraded')).toBe(false);
  });

  it('拡張子は大文字小文字を区別しない（Note.MD）', () => {
    expect(convertNote('[x](Note.MD)', ctx()).pendingLinks).toHaveLength(1);
  });

  it('埋め込みでない添付リンク [資料](files/a.pdf) もアップロード対象になる', () => {
    const r = convertNote('[資料](files/a.png) と [外部](https://x/a.pdf) と [メール](mailto:a@b.c)', ctx());
    expect(r.pendingFiles).toHaveLength(1);
    expect(r.pendingFiles[0]?.targetPath).toBe('Attachments/image.png');
    expect(r.markdown).toBe('資料⟦o2n-file-0⟧ と [外部](https://x/a.pdf) と [メール](mailto:a@b.c)');
  });

  it('解決できない添付リンクは warning、その他の拡張子（.txt 等）はそのまま', () => {
    const r = convertNote('[x](a.pdf) [y](memo.txt)', { ...ctx(), resolveAttachment: () => null });
    expect(r.entries.some((e) => e.category === 'warning' && e.message.includes('a.pdf'))).toBe(true);
    expect(r.markdown).toContain('[y](memo.txt)');
  });
});

describe('HTML コメントと取りこぼし記法（#137, #141）', () => {
  it('<!-- --> は削除される（複数行・コードブロック/インラインコード内は対象外）', () => {
    const r = convertNote('a<!-- x -->b\n<!--\n複数行\n-->\nc `<!-- keep -->`\n```\n<!-- code -->\n```', ctx());
    expect(r.markdown).toBe('ab\n\nc `<!-- keep -->`\n```\n<!-- code -->\n```');
    expect(r.entries.some((e) => e.message.includes('HTMLコメントを2件'))).toBe(true);
    expect(convertNote('a <!-- 閉じない', ctx()).markdown).toBe('a <!-- 閉じない');
  });

  it('山括弧パスとタイトル付きの md 画像・リンクを変換する', () => {
    expect(convertNote('![alt](<my pic.png>)', ctx()).pendingFiles).toHaveLength(1);
    expect(convertNote('![alt](pic.png "タイトル")', ctx()).pendingFiles).toHaveLength(1);
    const r = convertNote('[x](<Note B.md>) と [y](Note%20B.md "t")', ctx());
    expect(r.markdown).toBe('⟦o2n-link-0⟧ と ⟦o2n-link-1⟧');
  });

  it('コードブロックの後ろにある脚注定義も、前の本文の参照に展開される', () => {
    const r = convertNote('主張[^1]です。\n\n```js\nconst a = x[^1];\n```\n\n[^1]: 出典はX\n', ctx());
    expect(r.markdown).toBe('主張 (出典はX)です。\n\n```js\nconst a = x[^1];\n```\n\n\n');
    expect(r.entries.filter((e) => e.message.includes('脚注 [^1]'))).toHaveLength(1);
    // 定義が先、参照がコードブロックの後ろでも同じ
    expect(convertNote('[^n]: 注記\n\n```\ncode\n```\n\n本文[^n]', ctx()).markdown).toBe('\n\n```\ncode\n```\n\n本文 (注記)');
  });

  it('どこからも参照されない脚注定義は本文に文字として残す（markdown v2 は [^…] を出典として読むのでエスケープする）', () => {
    expect(convertNote('本文\n\n[^1]: 参照の無い注記\n    続き\n', ctx()).markdown).toBe('本文\n\n\\[^1]: 参照の無い注記\n    続き\n');
    // 参照がコードブロック内にしか無い場合も定義の文章は消えない（コードブロックの中はエスケープしない）
    expect(convertNote('```\nx[^1]\n```\n\n[^1]: 注記\n', ctx()).markdown).toBe('```\nx[^1]\n```\n\n\\[^1]: 注記\n');
  });

  it('インライン脚注と複数行脚注を文中展開する', () => {
    expect(convertNote('本文^[注記] 続き', ctx()).markdown).toBe('本文 (注記) 続き');
    expect(convertNote('x[^1]\n\n[^1]: 一行目\n    二行目\n\n後', ctx()).markdown).toBe('x (一行目 二行目)\n\n後');
  });

  it('同じノート内の [[#見出し]] は自ページへのリンク、![[#…]] は文字にして報告する', () => {
    const r = convertNote('[[#見出し]] と [[#見出し|表示]] と ![[#埋め込み]] と [[]]', { ...ctx(), sourcePath: 'Self.md' });
    expect(r.markdown).toBe('⟦o2n-link-0⟧ と ⟦o2n-link-1⟧ と 埋め込み と [[]]');
    expect(r.pendingLinks.map((l) => [l.targetPath, l.displayText])).toEqual([['Self.md', '見出し'], ['Self.md', '表示']]);
  });

  it('行末のブロック ID を取り除く（数式やインラインコード内は残す）', () => {
    expect(convertNote('段落 ^abc-123\n^solo\n$x^2$ と `a ^b`', ctx()).markdown).toBe('段落\n\n$x^2$ と `a ^b`');
  });

  it('リスト項目内の字下げされた callout も字下げを保って変換する', () => {
    expect(convertNote('- 親\n  > [!tip] T\n  > 本文\n- 次', ctx()).markdown).toBe('- 親\n  <callout icon="🔥" color="green_bg">**T**<br>本文</callout>\n- 次');
  });

  it('新しい正規表現は大量反復でも短時間で終える', () => {
    for (const evil of ['![a](<' + 'x'.repeat(50_000), '[a](b ' + '"'.repeat(50_000), '^[' + 'a'.repeat(50_000), ' ^a'.repeat(30_000) + '!', '<!--'.repeat(20_000), ' '.repeat(50_000) + '> [!x'] ) {
      const started = Date.now();
      convertNote(evil, ctx());
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });
});

describe('リスト項目の中のコードブロック', () => {
  it('タブや 4 スペースで字下げされた fence の中身は変換されず、そのまま残る', () => {
    const src = [
      '- 手順1:',
      '\t```bash',
      '\tif [[ -f a.txt ]]; then echo "50%% done"; fi  # %% x',
      '\tx==1 && y==2',
      '\t<!-- keep -->',
      '\t```',
      '- 手順2:',
      '    ```bash',
      '    [[ -d dir ]] && echo ok',
      '    ```',
      '- [[後]]',
    ].join('\n');
    const r = convertNote(src, ctx());
    expect(r.markdown).toBe(src.replace('[[後]]', '⟦o2n-link-0⟧'));
    expect(r.pendingLinks.map((l) => l.displayText)).toEqual(['後']);
    expect(r.entries.filter((e) => e.message.includes('コメント'))).toEqual([]);
  });

  it('リスト記号と同じ行で始まる fence と、番号付きリストの中の fence も同じ', () => {
    const src = '- ```sh\n  [[ -f a ]] && echo ==x==\n  ```\n10. 項目\n\n    ~~~\n    %%a%% [[b]]\n    ~~~\n';
    const r = convertNote(src, ctx());
    expect(r.markdown).toBe(src);
    expect(r.pendingLinks).toEqual([]);
  });

  it('コードの中身に書かれた、より深い字下げの fence では閉じない', () => {
    const src = '````md\n    ```\n    [[A]]\n    ```\n````\n- x\n    ```\n        ```\n    [[B]]\n    ```\n[[C]]';
    expect(convertNote(src, ctx()).pendingLinks.map((l) => l.displayText)).toEqual(['C']);
  });

  it('リストの外で 4 スペース字下げされた ``` は従来通り fence として扱わない', () => {
    const r = convertNote('段落\n\n    ```\n\n[[A]]\n\n- 項目\n\n段落\n\n\t```\n\n[[B]]', ctx());
    expect(r.pendingLinks.map((l) => l.displayText)).toEqual(['A', 'B']);
  });

  it('字下げされた fence 内の dataview もコードブロックとして報告される', () => {
    const r = convertNote('- q\n\t```dataview\n\tLIST FROM [[x]]\n\t```\n', ctx());
    expect(r.pendingLinks).toEqual([]);
    expect(r.entries.some((e) => e.message.includes('dataviewコードブロック'))).toBe(true);
  });
});

describe('Object.prototype と同名の callout 種別', () => {
  it('[!constructor] は未知の種別としてデフォルト表示になる', () => {
    const r = convertNote('> [!constructor] t\n> body', ctx());
    expect(r.markdown).toBe('<callout icon="ℹ️" color="gray_bg">**t**<br>body</callout>');
    expect(r.entries.some((e) => e.message.includes('未知のcallout種別 "constructor"'))).toBe(true);
  });
});

describe('markdown v2 で独立させるブロック（docs/questions.md §27）', () => {
  const img = (n: string) => `![${n}](https://example.com/${n}.png)`;
  const noFile = ctx({ resolveAttachment: () => null });

  it('段落の中の外部画像は、前の文・画像・後ろの文に分ける（前の文は前の行と、後ろの文は次の行と同じ段落のまま）', () => {
    const r = convertNote(`A\nB ${img('x')} C\nD`, noFile);
    expect(r.markdown).toBe(`A\nB\n\n${img('x')}\n\nC\nD`);
    expect(r.entries).toHaveLength(0);
  });

  it('画像だけの行は前後に空行を入れ、同じ行の画像どうしも分ける', () => {
    expect(convertNote(`前\n${img('a')} ${img('b')}\n後`, noFile).markdown).toBe(`前\n\n${img('a')}\n\n${img('b')}\n\n後`);
    // 本文の先頭・末尾やコードブロックの隣には空行を足さない
    expect(convertNote(img('a'), noFile).markdown).toBe(img('a'));
    expect(convertNote(`\`\`\`\nx\n\`\`\`\n${img('a')}\n`, noFile).markdown).toBe(`\`\`\`\nx\n\`\`\`\n${img('a')}\n`);
  });

  it('リスト・引用・表・見出しの中の外部画像とリンク付きの画像はリンクにし、件数を降格として報告する', () => {
    const r = convertNote(`- 項目 ${img('a')}\n> ${img('b')}\n| ${img('c')} |\n## ${img('d')}\n[${img('e')}](https://example.com)`, noFile);
    expect(r.markdown).toBe(
      '- 項目 [a](https://example.com/a.png)\n> [b](https://example.com/b.png)\n| [c](https://example.com/c.png) |\n## [d](https://example.com/d.png)\n[e](https://example.com)',
    );
    expect(r.entries.filter((e) => e.category === 'downgraded').map((e) => e.message)).toEqual([
      '画像 5 件はリスト・引用・表・見出しなどの中にあり Notion の画像ブロックにできないため、リンクにしました',
    ]);
    // alt が空ならリンクの文字は URL
    expect(convertNote('- ![](https://example.com/a.png)', noFile).markdown).toBe('- [https://example.com/a.png](https://example.com/a.png)');
  });

  it('インラインコードとコードブロックの中の画像の記法はそのまま', () => {
    expect(convertNote(`文 \`${img('a')}\` 文`, noFile).markdown).toBe(`文 \`${img('a')}\` 文`);
    expect(convertNote(`\`\`\`md\n- ${img('a')}\n\`\`\``, noFile).markdown).toBe(`\`\`\`md\n- ${img('a')}\n\`\`\``);
  });

  it('添付のプレースホルダーだけの行は前後の文と別のブロックにする（Pass3 が添付を元の位置に入れられるように）', () => {
    expect(convertNote('前の行\n![[pic.png]]\n次の行', ctx()).markdown).toBe('前の行\n\n⟦o2n-file-0⟧\n\n次の行');
    // 文中の添付リンクは文と一緒のまま
    expect(convertNote('資料は [[pic.png]] です', ctx()).markdown).toBe('資料は pic.png⟦o2n-file-0⟧ です');
  });

  it('1 行に書いた $$…$$ は複数行の数式ブロックにする', () => {
    expect(convertNote('前\n$$E = mc^2$$\n後', noFile).markdown).toBe('前\n\n$$\nE = mc^2\n$$\n\n後');
    expect(convertNote('文中の $x$ と $$y$$ はそのまま', noFile).markdown).toBe('文中の $x$ と $$y$$ はそのまま');
  });

  it('callout の本文の画像だけの行は、複数行形式の子ブロックにする', () => {
    const r = convertNote(`> [!note] T\n> 本文\n> ${img('a')}\n> 続き`, noFile);
    expect(r.markdown).toBe(`<callout icon="💡" color="blue_bg">\n**T**\n本文\n\n${img('a')}\n\n続き\n</callout>`);
    // 文の途中の画像は 1 行形式の中なのでリンク
    expect(convertNote(`> [!note] T\n> 本文 ${img('a')}`, noFile).markdown).toBe(
      '<callout icon="💡" color="blue_bg">**T**<br>本文 [a](https://example.com/a.png)</callout>',
    );
  });

  it('見つからない画像は文字として残し、脚注の参照・定義の残りは [^ をエスケープする', () => {
    expect(convertNote('文 ![a](無い.png) 文', noFile).markdown).toBe('文 !\\[a\\](無い.png) 文');
    expect(convertNote('定義の無い参照[^9]', noFile).markdown).toBe('定義の無い参照\\[^9]');
    // 2 回目の変換（埋め込み先の本文が展開元でもう一度通る）で二重にエスケープしない
    const embedded = convertNote('![[Inner]]', {
      ...noFile,
      embedMode: 'inline',
      resolveNoteLink: () => 'Inner.md',
      readNote: () => `参照[^9] と ${img('a')}\n- ${img('b')}`,
      contextFor: () => noFile,
    });
    expect(embedded.markdown).toContain('参照\\[^9] と\n\n![a](https://example.com/a.png)\n\n- [b](https://example.com/b.png)');
    expect(embedded.markdown).not.toContain('\\\\[^9]');
  });
});
