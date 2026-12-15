# 実装中の質問・仕様書からの逸脱点

仕様書§0の指示に基づき、実装中に生じた不明点・判断・仕様書との差分をここに集約する。

## 1. Notion SDKを使わず fetch ベースの自前HTTPクライアントを実装した

**該当**: `packages/core/src/notion-client.ts`

仕様書§3は `@notionhq/client` の使用を前提とし、「markdown系メソッド（`pages.retrieveMarkdown` /
`pages.updateMarkdown` 等）に対応」と書かれているが、本セッションはネットワークアクセスがなく
実際のSDKの型・メソッド名を確認できなかった。§0の指示（「SDKが未対応の場合はraw `client.request()` で
直接実装」）に従い、SDKには依存せず`fetch`を直接使うHTTPクライアントとして実装した。
エンドポイント・ヘッダー（当初は `Notion-Version: 2026-03-11`、2026-12 から `2026-12-01`）・リクエストボディは仕様書§4.1に準拠している。

当初は「実ワークスペースで検証後、SDKのmarkdown系メソッドが使えると判明すれば置き換えを検討する」として
`package.json`に`@notionhq/client`を残していたが、その後の実ワークスペース検証で自前のfetch実装が
正しく動作することを確認済み（markdown APIの実際のリクエスト形も検証し、docs/spec.mdに反映）。
SDKへ置き換える理由がなくなったため、**2026-08-23に未使用依存として削除した**（v0.2.9）。
インストールサイズを約1.6MB削減し、サプライチェーンの攻撃面も縮小している。
今後SDKが必要になった場合は、その時点で改めて追加する。

## 2. リンク/添付プレースホルダーの形式を変更した

**該当**: `packages/core/src/converter.ts`

仕様書§5 F4は `⟦o2n:link:リンク先相対パス⟧` という単一の相対パス埋め込み形式を示しているが、
以下のケースをこの形式だけでは表現できない:

- 同一ノートへのエイリアス違いリンク（`[[Note|表示名A]]` と `[[Note|表示名B]]` が同じページ内に複数回出現する場合）
- 見出しリンク（`[[Note#見出し]]`）の降格時の表示テキスト（`Note > 見出し`）

これらは「リンク先パス」だけでなく「そのリンク固有の表示テキスト」も保持する必要があるため、
実装では `⟦o2n:link:N⟧` / `⟦o2n:file:N⟧`（Nはノート内の出現順連番、ノートごとにリセット）を
プレースホルダーとし、実際のリンク先パス・表示テキスト・フォールバックテキストは
`ConvertNoteResult.pendingLinks` / `pendingFiles`（構造化データ）で別途保持する設計にした。
一意性・Pass2での置換ロジックという要件自体は満たしている。

## 3. `state.json` に `folders` キーを追加した

**該当**: `packages/core/src/types.ts`, `packages/core/src/state.ts`

仕様書§5 F5のstate.jsonスキーマ例には `notes` と `files` のみが示されているが、これは「例」であり
（`state.jsonスキーマ例:` という見出し）、フォルダ自体の状態（page_treeモードの親ページID、
databaseモードのDB ID・data source ID）を永続化する仕組みが無いとPass1の途中再開時に
フォルダ（親ページ/DB）を二重作成してしまう。そのため `folders: Record<string, FolderState>` を
仕様の許容範囲として追加した。既存の（folders無し）state.jsonを読み込んだ場合は空オブジェクトとして
扱われ後方互換になっている（`state.ts` `StateStore.load`参照）。

## 4. MCPの `start_migration` に `plan` パラメータが無い点の解釈

**該当**: `packages/mcp-server/src/index.ts`

仕様書§9の表では `start_migration` の入力は `vaultPath, parentPageId, dryRun` のみで、計画ファイルへの
参照が無い。`scan_vault → get_plan → update_plan → start_migration` という対話フローから、
`get_plan`/`update_plan` が `.o2n/plan.json` を暗黙に読み書きし、`start_migration` はその
既存計画ファイルを読み込んで実行する設計と解釈した（`plan-store.ts` の `loadOrCreatePlan`）。
計画が存在しない場合は `get_plan` 相当のデフォルト自動生成を `start_migration` 内でも行うようにしている。

## 5. マルチパートファイルアップロードは全パート送信後に `/complete` を呼ぶ（2026-09-20 修正）

**該当**: `packages/core/src/migrator.ts` `uploadFile`、`notion-client.ts` `completeFileUpload`

単発アップロード（20MiB以下）は実ワークスペースで検証済み。`createFileUpload`時に`content_type`を
明示しないと、送信時に「作成時に決定された元のcontent typeと一致しない」400エラーになることが判明し、
拡張子からMIMEタイプを推定して明示するよう修正した。また、作成直後（数百ms以内）に送信すると同エラーが
発生するケースがあり、1回リトライすることで回避している。

マルチパート（20MiB超）は当初「各パートを `POST /v1/file_uploads/:id/send` に順次送信する」だけの
実装で、完了ステップを呼んでいなかった（#65）。Notion公式ガイド
[Sending larger files](https://developers.notion.com/guides/data-apis/sending-larger-files) は
「全パート送信後に [Complete a file upload](https://developers.notion.com/reference/complete-a-file-upload)
（`POST /v1/file_uploads/:id/complete`、ボディなし）を呼ぶ」ことを必須としており、これを呼ばないと
アップロードは `pending` のまま完了しない。現在は全パート送信後に `/complete` を呼び、レスポンスの
`status` が `uploaded` でなければエラーにしている。パートサイズ規約（各パート5〜20 MiB、最終パートのみ
5 MiB未満可）は20 MiB分割で満たしている。

テストは `MigratorOptions.multipartPartSizeBytes` でパートサイズを1 KiBに差し替え、2.5 KiBのファイルで
「3パート送信 → complete」の順序を検証している（`migrator.test.ts`）。実ワークスペースでの20 MiB超
ファイルは #82 の全体動作確認で実機確認済み: 25 MiB のファイルが `number_of_parts: 2` で送信され、
`/complete` 後に `GET /file_uploads/:id` が `status: uploaded`（sent 2/2）を返し、video ブロックとして
ページに貼られた（2026-09-20）。

---

## 6. コードブロック内のwikilink/highlight等は変換対象外にした

**該当**: `packages/core/src/converter.ts` `splitCodeFences`

仕様書には明記が無いが、フェンス付きコードブロック（\`\`\`...\`\`\`）内のテキストは
wikilink変換・ハイライト降格・コメント削除・脚注展開の対象から除外した（コードの中身を
誤って書き換えないため）。dataview/mermaidコードブロックの「そのまま保持」という挙動とも整合する。

## 7. インラインコード（バッククォート1つ）内は変換対象から除外する（2026-09-20 対応済み）

**該当**: `packages/core/src/converter.ts` `protectInlineCode`

以前は fenced code block のみを変換対象外にしており、`` `[[x]]` `` や `` `==x==` `` のような
インラインコード内の記法も変換されていた（#79）。現在は各変換の前にインラインコード
（`` `x` `` と `` ``x`` ``）を番兵に退避し、変換後に戻すことで fenced code block と同じ扱いにしている。

---

## 8. `PATCH /v1/pages/:id/markdown` の実際のボディ形式（実ワークスペースで検証済み）

**該当**: `packages/core/src/notion-client.ts` `MarkdownUpdateBody`

当初 `{ content_updates: [{ type, old_str, new_str, ... }] }` という形式を想定していたが、実際は
操作全体を表す`type`をトップレベルに置き、対応するキーの中にネストする形式だった:

```json
{ "type": "update_content", "update_content": { "content_updates": [{ "old_str": "...", "new_str": "..." }] } }
```

`insert_content`/`replace_content`も同様の構造（`content`フィールド名、`position`のオブジェクト形式等）。
1回のPATCHで送れる操作は単一の種類のみ。

## 9. `POST /v1/databases` の実際のリクエスト形式（実ワークスペースで検証済み）

**該当**: `packages/core/src/notion-db.ts` `createDatabaseForFolder`

- `parent`に`type: 'page_id'`の明示が必須（省略すると400）
- `properties`はトップレベルではなく`initial_data_source.properties`配下に置く必要がある
- データベース行ページ作成時、`parent`に`type: 'data_source_id'`の明示も必須
- レスポンスのdata source idは`data_sources[0].id`で取得できる（想定どおり）

## 10. `PATCH /v1/blocks/:id/children` の `after` パラメータは廃止済み（実ワークスペースで検証済み）

**該当**: `packages/core/src/notion-client.ts` `appendBlockChildren`

`after`パラメータは廃止されており指定すると400になる。代わりに
`position: { type: 'after_block', after_block: { id } }`を使う。

## 11. ハイライトはネイティブの `<span color="...">` に変換する（実ワークスペースで検証済み）

**該当**: `packages/core/src/converter.ts` `convertHighlights`

`<span color="yellow_bg">text</span>`はrich_textのcolor annotationとして正しく保存されることを
実ワークスペースで確認した。当初は太字への降格を想定していたが、不要な情報劣化だったため
ネイティブハイライトに変換するよう変更した。数式（`$...$`/`$$...$$`）はそのまま渡すだけで
正しくequationオブジェクトとして保存されることも確認済み。

## 12. 添付プレースホルダーはブロックタイプを限定せず検索する（実ワークスペースで検証済み）

**該当**: `packages/core/src/migrator.ts` Pass 3

添付プレースホルダーが箇条書き行にある場合、Notionは`paragraph`ではなく`bulleted_list_item`として
ブロック化する。ブロックタイプを限定せず、プレースホルダー文字列を含むブロックを探すようにしている。

## 13. dry-run実行はstate.jsonへの書き込みを一切行わない

**該当**: `packages/core/src/state.ts` `StateStore`

dry-run実行後にstate.jsonへ書き込みが残っていると、直後の本実行が「既に作成済み」と誤判定し
実際のAPI呼び出しをスキップしてしまう不具合が実ワークスペースで見つかった。`StateStore`に
`readOnly`モードを追加し、dry-run時は既存state.jsonの読み込み（進捗表示用）のみ行い、書き込みは
一切行わないようにした。

## 14. Pass2（リンク解決）の失敗はノートを`failed`にせず`created`のまま保持する

**該当**: `packages/core/src/migrator.ts` Pass 2

Pass2が失敗した際にノート状態を`failed`にすると、resume時にPass1が「未作成」と誤判定し、
既にNotion上に作成済みのページを重複作成してしまう不具合が実ワークスペースで見つかった。
Pass2失敗時は`created`のまま保持し、次回resumeでPass2のみ再試行されるようにしている。

## 15. 同一添付ファイルへの2箇所目以降の参照が解決されない不具合（実ワークスペースで発見・修正済み）

**該当**: `packages/core/src/migrator.ts` Pass 3

同じ添付ファイル（例: `image.png`）を1つのノート内で複数回参照（`![[image.png]]`と
`![alt](Attachments/image.png)`など）すると、ファイルレベルの状態が最初の出現で`attached`に
なった時点で、2箇所目以降のプレースホルダー処理が早期continueでスキップされ、
プレースホルダー文字列（`⟦o2n-file-N⟧`）がテキストとして残ってしまう不具合があった。
ファイルの「アップロード」はターゲットパス単位でdedupすべきだが、「ブロックへの添付」は
プレースホルダーの出現ごとに毎回試みる必要があるため、早期continueの条件を`skipped`
（サイズ超過）のみに限定した。

## 16. ノート埋め込みの降格に`<callout>`を使うと周辺構造が壊れる不具合（実ワークスペースで発見・修正済み）

**該当**: `packages/core/src/converter.ts` 埋め込みノートの降格処理

`![[ノート]]`（ノート埋め込み）の降格を`<callout icon="📎" ...>埋め込み: [...]</callout>`という
形で実装していたが、`<callout>`はブロックレベル要素のため、箇条書き行の途中などインラインの
位置に出現すると、Notion側のmarkdownパーサーが正しく解釈できず、閉じタグが意図しない位置に
出力され、周辺（frontmatterメタcalloutなど）の構造まで壊れることが実ワークスペースで判明した。
calloutは使わず、他の降格ケース（見出しリンク・ブロック参照）と同様にプレーンなリンクテキストに
変換するよう修正した。

## 17. frontmatterのDate値がJSON.stringifyで不格好な引用符付き文字列になっていた

**該当**: `packages/core/src/notion-blocks.ts` `buildFrontmatterMetaCallout`

gray-matter(js-yaml)は無引用のYYYY-MM-DD等をDate型としてパースするが、この値を
`typeof v === 'object'`分岐で`JSON.stringify`していたため、メタcallout内で
`"2026-01-01T00:00:00.000Z"`という引用符付きISO文字列になっていた。Date型を先に判定し、
`YYYY-MM-DD`形式に整形するよう修正した。

## 18. dataviewコードブロックの言語識別子はNotion側で保持されない（既知の制約、未対応）

**該当**: `packages/core/src/converter.ts`（変換自体は行っていない）

コードブロック本文はそのまま保持されるが、\`\`\`dataview という言語識別子はNotion側が
認識せず、読み込み後は別の言語（環境によって変わりうる）にフォールバックされることが
実ワークスペースで確認された。内容の欠落は無いため対応は見送っている。

## 19. `<details>` トグルは複数行形式でのみ認識され、内側の `<callout>` も保持される（実ワークスペースで検証済み、2026-09-20）

**該当**: `packages/core/src/converter.ts` `convertCallouts`（折りたたみ callout `[!type]-` → トグル、#75）

`POST /v1/pages` の `markdown` で `<details>` を1行に書くと（`<details><summary>T</summary>本文</details>`）
認識されず、エスケープされたプレーンテキストの段落になる。次のように `<details>` / `<summary>` /
本文 / `</details>` を別々の行にすると `toggle` ブロックになり、本文の `<callout>` はトグルの
子ブロック（callout）として保持される。summary と本文の間の空行は無くてもよい。

```
<details>
<summary>**タイトル**</summary>
<callout icon="💡" color="blue_bg">本文</callout>
</details>
```

このため Obsidian の折りたたみ callout（`> [!note]- タイトル`）は上記形式に変換している。
`[!note]+`（既定で開く）は Notion の callout が常に展開表示のため通常の callout のまま。

同じ検証で確認した他の挙動:
- `#####` / `######`（h5/h6）は Notion 側で自動的に `heading_4` になる（本文の欠落なし）。#73 参照
- `- [/]` `- [-]` などタスクの拡張状態は `to_do` にならず、`[/] text` という文字列を含む
  `bulleted_list_item` になる。#79 参照

## 20. ネストしたブロック直後への挿入は「直接の親」を `PATCH /blocks/:id/children` の対象にする（実ワークスペースで検証済み、2026-09-20）

**該当**: `packages/core/src/migrator.ts` `findPlaceholderBlocks` / Pass3

`position: { type: 'after_block', after_block: { id } }` の `id` は、PATCH 対象ブロックの**直接の子**で
なければならない。ネストしたリスト項目（`  - ![[img.png]]`）内のプレースホルダーに対してページIDを
対象にすると `400 Block ID … to append children after is not parented by <pageId>` になる。
#66 でネスト探索を入れた際に挿入先をページ固定のままにしていたため、#82 の全体動作確認で発覚。
探索時に親IDを一緒に記録し、その親に対して挿入するよう修正した（#100）。

同じ全体動作確認（fixture 23ノート・添付6件を「全体動作確認 #82 (削除可)」配下へ移行、
`verify --deep` 不一致0）で確認した各項目:
- callout 全種別・別名（#74）、折りたたみ callout → トグル（#75）、色付きハイライト（#76）、
  aliases リンク（#77）、h5/h6 → h4（#73）、タスク拡張状態（#79）、インラインコード保護（#79）、
  Excalidraw の画像化・`.base` のスキップ（#78）、100ブロック超＋ネストリスト内の添付（#66）、
  埋め込みのインライン展開と見出しセクション展開（#80）はいずれも期待通り
- DBモード（#67）: `DatabaseFolder` の3行が `data_source_id` 親で作成され、`FrontmatterAllTypes.md` の
  2000字超 `longtext` を含むノートもエラーなく作成される

## 21. `<callout>` は複数行形式でコードブロック・ネストした callout を子ブロックとして持てる（実ワークスペースで検証済み、2026-09-21）

**該当**: `packages/core/src/converter.ts` `renderCallout`（#104, #110）

§16 では「callout 内の改行は `<br>` にする」としていたが、これは1行形式の話。次のように
`<callout …>` と `</callout>` を別行にし、間に改行区切りで段落・コードブロック・`<callout>` を
置くと、それぞれ callout の子ブロック（paragraph / code / callout）として保存される。

```
<callout icon="💡" color="blue_bg">
**タイトル**<br>前の行
```js
const x = 1;
```
後の行
</callout>
```

o2n はプレーンな本文だけの callout は従来の1行形式、コードブロックやネストした callout を
含む場合だけこの複数行形式を使う。合わせて、fence 検出は `>` で始まる行を対象外にし
（callout 本文の `> ```` を通常のコードブロックと誤認して callout が途中で閉じていた）、
`%% … %%` コメントの除去は fence 分割の前に本文全体へ行うようにした（コードブロックを
またぐコメントが公開されていた、#106）。

## 22. 文中の添付プレースホルダーはブロックを削除せず本文から取り除く（v0.3.1、2026-09-21）

**該当**: `packages/core/src/migrator.ts` `richTextWithoutPlaceholder` / Pass3

Pass3 はプレースホルダーを含むブロックの直後に添付ブロックを挿入し、プレースホルダーの
ブロックを削除していた。`![[img.png]]` が単独行に書かれる限り問題なかったが、#109 で
`[資料](files/a.pdf)` のような文中の添付リンクもアップロード対象にしたところ、v0.3.1 の
全体動作確認で「プレースホルダーと同じ段落の文章が丸ごと消える」ことが判明した。
現在はブロックの rich_text がプレースホルダーだけなら削除、他の文字があれば
`PATCH /blocks/:id` でプレースホルダー文字列だけを取り除く（周囲の文章は残る）。
実ワークスペースで `md リンク: … / [添付](document.pdf) / … の後` の段落が
`md リンク: … /  / … の後` ＋ 直後に pdf ブロック、となることを確認した。

## 23. Claude プラグインの設定値は既定値のまま文字列で MCP サーバーに渡る（2026-09-27）

`plugin/` を Claude Code 2.1.283 で `--plugin-dir` 読み込みし、環境変数を記録するだけのサーバーに差し替えて確認した。

- 設定していない `userConfig` は `default` の値で置き換わる。文字列は `""`、boolean の `false` は文字列 `"false"`、number の `2` は `"2"` として環境変数に入った。
- そのため boolean の「Allow writing to Notion」をオンにすると `O2N_ENABLE_MCP_WRITE=true` になる。サーバーは従来の `1` に加えて `true` も有効とみなす（#165）。
- トークン欄が空だと `NOTION_TOKEN=""` になる。空は未設定として扱い、`o2n login --token` で保存したトークンへフォールバックする（#164）。
- Cowork は設定画面を出さず、既定値のない設定を参照するサーバーを起動しない（公式ドキュメント「Plugin feature support across platforms」）。そのためすべての設定に既定値を置いている。既定値のままでは許可 vault が空になり、Cowork からは vault を読めない。

## 24. Cowork では保存ファイル（~/.o2n/mcp-settings.json）の設定で MCP サーバーを動かす（2026-09-27）

Cowork はプラグインの設定画面を出さないため、MCP サーバーには既定値（空・`false`）が渡る。#170 で、環境変数が空または `false` の項目は `o2n mcp allow` / `o2n mcp write on` で保存した値を使うようにした。

- 確認方法：設定を一切渡さずにプラグイン（ローカルビルドのサーバーを指す検証用コピー）を Claude Code で読み込み、Cowork と同じ条件を作った。この状態で会話から実移行し、32 ノート・14 添付が完了し、`verify --deep` の不一致は 0 件だった。
- `mcp write off` の後は本実行を、`mcp disallow` の後は走査を拒否することも確認した。
- Cowork 実機では未確認。Cowork のローカルセッションで、MCP サーバーの HOME が利用者のホームになる前提に立っている。
- `mcp allow` と `mcp write on` は対話端末でしか受け付けない。ただし疑似端末（`script` や Python の `pty`）で回避できることを確認しているので、誤操作・自動実行を防ぐ歯止めであって防御境界ではない（SECURITY.md に記載）。

## 25. プラグインの MCP サーバーは npx の完全なバージョン指定で起動し、plugin/ にロックファイルを置かない（#258 → #259、2026-11-14）

Claude のプラグインディレクトリに 0.7.3 を申請したところ、Blocking は「Local MCP servers accepted only from Verified organizations」の 1 件で、npx の起動に「Runs a pinned npx or uvx package」「Launcher lock missing」「Package launcher without an exact version」の警告が出た。

- #258 で `plugin/` に `package.json` と `package-lock.json` を置き、Claude Code がインストール時に入れた依存を `node ${CLAUDE_PLUGIN_ROOT}/node_modules/...` で起動するようにした。Claude Code 2.1.325 ではインストールと起動まで動いた。
- しかしディレクトリの Validate では Blocking が 5 件に増えた。「Dependency installs from a lockfile accepted only from Verified organizations」「Config file fields outside the allowed list accepted only from Verified organizations」（`package.json` の `dependencies` など）「Dependency install may change what the directory checked」（`node_modules` 内のファイルを直接起動するのは不可。npx の完全なバージョン指定か、`node_modules` の外に置いたファイルから読み込む形にする）など。
- ロックファイルからのインストールは Verified 組織でないと受け付けられないので、#259 で npx 起動に戻し、`plugin/` にロックファイルを置かないことをテストで確かめるようにした。Verified 組織になった場合も、起動は npx の完全なバージョン指定のままにする。
- 「Package launcher without an exact version」はプラグインの README と `plugin.json` の説明にあるバージョンなしの `npx @tk_wfl/...` が原因と考え、すべてプラグインと同じバージョンで書くようにした（テストで確かめる）。
- Verified 組織になる条件・申請手続きは公開されていない（2026-11-14 時点）。開発者ポータルの Get help / Contact Anthropic か directory@anthropic.com で問い合わせる。

## 26. 申請するプラグイン（plugin/）は MCP サーバーを持たず、MCP 付きの完全版は plugin-mcp/ で配る（#317、2026-12-14）

0.8.1 のコミットでも、プラグインディレクトリの Blocking は `plugin/.mcp.json` の 2 件だった。以前からの「Local MCP servers accepted only from Verified organizations」に加えて、それまで警告だった「Runs a pinned npx or uvx package」も Blocking（このバージョンは止まる）になった。

- Verified 組織になる見込みが立たないので、申請中のパスとブランチ（`plugin-release` の `plugin`）はそのままにして、`plugin/`（o2n）から `.mcp.json` と `userConfig` を外した。代わりにスキル `migrate-vault` が、`npx -y @tk_wfl/o2n-cli@<version>` のコマンドを 1 つずつ実行するよう Claude に教える。
- ディレクトリの公開チェックリストでは、パッケージランチャーの審査対象は MCP サーバー・フック・スクリプトのコマンドと、スキルやコマンドの `` !`…` `` 行で、「SKILL.md が Claude に実行を指示するだけのもの」は対象外とされている。そのため `plugin/` にはフック・スクリプト・`` !`…` ``・`allowed-tools` の事前許可を置かず、テストで確かめる。コマンドは毎回 Claude Code の確認を通る。
- MCP サーバーが持っていた歯止め（許可 vault、書き込みの既定オフ、確認フレーズ）は o2n には無い。代わりにスキルで、トークンを扱わないこと、dry run の結果を見せて利用者が了承するまで本実行しないことを指示している。
- MCP 付きの完全版は `plugin-mcp/`（o2n-mcp）に移し、マーケットプレイス（`TK-WFL/o2n`）から引き続き配る。以前の `o2n@o2n` 利用者は、MCP のツールを使い続けるには o2n-mcp を入れ直す必要がある（README に記載）。
- Cowork ではコマンドが隔離された環境で動き、`~/.o2n` に保存したトークンが見えないため、o2n ではなく o2n-mcp を案内する。
- Claude Code 2.1.346 の `claude plugin validate` では、`plugin/` も `plugin-mcp/` も「These checks found nothing to report」。ただしこれはディレクトリの審査の一部だけで、Verified 組織の規則は含まない。
- #318 をマージして再スキャンした 5e3a35c では、上の Blocking 2 件は解消し（6 件 fixed）、代わりに「Plugin text adds a server the plugin does not declare」が出た。`plugin/` の README とスキルに o2n-mcp の場所（`plugin-mcp/` へのリンク）と入れ方を書いていたため。別のプラグインにあるサーバーは「名前だけを書き、アドレスと入れ方は書かない」よう求められるので、#319 で o2n-mcp は名前とリポジトリの README へのリンクだけで案内し、入れ方はリポジトリの README と `plugin-mcp/README.md` だけに書くようにした（テストで確かめる）。

## 27. markdown は Notion-flavored Markdown（v2）で読み書きする（Notion MCP で確認、2026-12-13）

Notion は enhanced markdown（v1）を 2026-10-30 に非推奨にし、Notion-Version 2026-12-01 で既定を v2 にした。v1 はすべてのバージョンで廃止される予定で、日付は 3 か月以上前に告知される（[移行ガイド](https://developers.notion.com/guides/data-apis/migrate-to-notion-flavored-markdown)）。o2n は（#342 の時点では Notion-Version 2026-03-11 のまま、その後 2026-12-01 に上げても）ページの作成（`POST /pages` の markdown）・本文の更新（`PATCH .../markdown`）・取得（`GET .../markdown`）に `markdown_version: "v2"` を付ける。

v2 の解釈は、Notion MCP（同じ Notion-flavored Markdown を使う）でテスト用ページに書いて確かめた。REST API で `markdown_version: "v2"` を付けた実移行も 2026-12-13 に確かめた（この節の最後の項目と §28）。

- 単一の改行は同じブロックの中の改行（`<br />`）になる。v1 は 1 行が 1 ブロックだった。段落・引用・リスト項目の続きの行が 1 つのブロックにまとまるのは Obsidian の表示と同じなので、そのままにした。
- 画像を文と同じ段落に置くと 400（`Markdown errors blocked parsing`）になり、ページの作成ごと失敗する。リスト項目の中、1 行の `<callout>` の中、画像の行の直前・直後に空行の無い文も同じ。引用の中の画像だけの行と、複数行の `<callout>` の中で空行に挟んだ画像は通る。o2n は段落の画像を前後に空行を入れて独立させ、リスト・引用・表・見出し・1 行の callout の中の画像とリンク付きの画像はリンクにする（降格として報告）。callout の本文に画像だけの行があれば複数行形式にする。
- 画像だけの行の `![a](x.png)`（相対パス）は、中身の無い画像ブロック（`<image>a</image>`）になる。見つからなかった画像は `!\[a\](x.png)` と文字にして残す。
- 添付のプレースホルダーだけの行も前後の文と同じ段落になる。Pass3 は添付をそのブロックの後ろに入れるので、前後に空行を入れて独立させる（v1 と同じ位置になる）。
- `<details><summary>…</summary>…</details>` はトグルに変換されるが `deprecated_tag` の警告になる。v2 は `<toggle>`、次の行がタイトル、空行の後に子ブロック。リスト項目の中で字下げしたトグルと、その中の callout も子ブロックになる。
- `<mention-page url="…"/>` も変換されるが非推奨。v2 は `<mention url="…"/>`（表示はページのタイトル）。
- `[^…]` は出典として読まれる。`本文[^1]` は「1」へのリンクになり、定義の行 `[^1]: 注記` は中身ごと消える。o2n は展開しなかった脚注の参照・定義を `\[^1]` と文字にする。
- `[a](missing.md)` は https://missing.md へのリンクになる。文中の `missing.md` のようなドメインに見える文字も http://missing.md へのリンクになる（エスケープした `\[a\](missing.md)` でも `missing.md` の部分はリンクになる）。解決できなかったリンクの元の表記は `[`・`]`・`_`・`*` などをエスケープして文字として残す。
- `$$E = mc^2$$` を 1 行で書くと数式ブロックにならない。`$$`・数式・`$$` の 3 行にする。文中の `$5 と $10` は文字のまま、`$E = mc^2$` はインラインの数式になる（v1 は文字のままだった）。
- 1 行の `<callout …>**T**<br>本文</callout>`、v1 の複数行形式の `<callout>`（子にコードブロック・入れ子の callout）、`<span color="yellow_bg">`、タブで字下げしたリストの入れ子、GFM の表は v1 と同じに読まれ、警告も出ない。コードブロック・表・見出し・callout・トグル・リスト・引用・数式ブロックは、直前の文との間に空行が無くても別のブロックになる。表の直後の空行の無い行は表の行になる（GFM・Obsidian と同じ）。
- `<sup>` `<div>` は取り除かれ中身は残る、`<mark>` は黄色のハイライト、`<kbd>` はインラインコードになる（`html_tag_autofix`）。`<iframe>` や `<foo>` は文字のまま残る（`unsupported_tag`）。HTML コメント `<!-- -->` は文字として残る（o2n は変換時に消している）。4 スペースで字下げしたコードは段落になる。
- `update_content` で一致しなかった `old_str` は `warnings` に `{"code":"no_match","message":"No matches found for …"}` として返る（#337 で報告に出している）。
- 2026-12-13 に REST API でテスト用 vault を実移行した（Notion-Version 2026-12-01、`markdown_version: "v2"`）。32 ノートすべて成功し、400 は 0 件、`verify --deep` も不一致 0 件。分割した本文の `insert_content`（100 ブロック超のノート）、添付の貼り付け、DB の行、callout・トグルも意図どおりだった。先頭の見出し 1 が消える問題だけが見つかった（§28）。

## 28. POST /pages の markdown の先頭の見出し 1 は Notion に取り除かれる（本物の API で確認、2026-12-13、#349）

**該当**: `packages/core/src/migrator.ts`（Pass1 のページ作成）、`packages/core/src/notion-blocks.ts` `startsWithHeading1`

テスト用 vault を本物の API で移行したところ、本文が `# 見出し` で始まるノート（18 件）で、その見出しがページから消えていた。テスト用ページに同じ本文を書き分けて確かめた結果:

| 書き方 | 見出し 1 |
|---|---|
| `POST /pages` の markdown の先頭が見出し 1（v2、Notion-Version 2026-12-01） | 消える |
| 同上、v1（Notion-Version 2026-03-11、`markdown_version` なし） | 消える |
| 同上、見出しの文言がタイトル（`properties.title`）と同じ | 消える |
| 先頭が見出し 2 | 残る |
| 見出し 1 が 2 つあり、先頭がその 1 つ目（1 回だけ試した） | 残る |
| 先頭に `<p />` を置き、その後に見出し 1 | 残る（空の段落も残る） |
| 本文なしで作ったページに `insert_content`（position: end）で入れる | 残る |
| `replace_content` で先頭に見出し 1 | 残る |

タイトルは送った `properties.title` のまま。ドキュメントには「`properties.title` を省くと最初の見出し 1 がタイトルになる」とだけあり、タイトルを渡したときの扱いは書かれていない。v1 でも同じなので、v2 への切り替え（#342）より前から起きていた。

o2n は、本文の最初のブロックが見出し 1 のとき（`startsWithHeading1`）だけ `POST /pages` を本文なしで出し、本文の最初の塊も `insert_content`（position: end）で入れる。増える API 呼び出しは該当するページで 1 回。ページを作った後の追記で失敗したときは、これまでどおりページの ID を残し、次の実行で `replace_content` で書き直す（その経路では見出しは残る）。テストのモック（`helpers/mock-notion.ts`）も、先頭の見出し 1 がそれだけのときは取り除くようにして、実機に合わせた。

## 29. 申請するプラグイン（plugin/）の文には npx を書かず、利用者が入れた o2n コマンドを使う（#359、2026-12-15）

0.8.1（e25213a）は、スキルが `npx -y @tk_wfl/o2n-cli@0.8.1 …` を Claude に実行させる書き方のままディレクトリの審査を通った。ところが、バージョンの数字と Node の要件の書き方を変えただけの 0.8.2（d0e3bd1）は、Blocking「Runs an npx or uvx package」で拒否された（指摘にファイル名は出ない）。説明は「実行時にパッケージを取得して動かすため、それが入れるものをすべては確かめられない」。#26 の「SKILL.md が実行を指示するだけのものは対象外」という読みは、今の審査には当てはまらない。同じ判定は他のプラグインでも SKILL.md の npx で出ていて、npx を外して対応している。

- `plugin/` のスキルは、利用者が自分のターミナルで入れた `o2n` を使う。最初に `o2n --version` を実行し、無ければリポジトリの README の入れ方を案内して待ち、スキルに書いたバージョンより古ければ更新を頼む。Claude 自身はパッケージを入れない。
- `plugin/` の文（README・スキル・plugin.json）に、パッケージを取得して実行するコマンド（`npx`・`uvx`・`npm install`・`pip install`・`curl … | sh` など）を書かないことをテストで確かめる。入れ方（`npm install -g @tk_wfl/o2n-cli`）はリポジトリの README だけに書く。
- バージョンの固定は、npx のピン留めから「written for o2n <version>」の記述に変わった。バージョン更新 PR で上げ忘れるとテストが落ちる。リリース前の確認（`scripts/smoke-plugin-cli.mjs`）は、そのバージョンを npm から起動できることを確かめる。
- `plugin-mcp/`（o2n-mcp）は、ディレクトリに出していないので `.mcp.json` の npx のままにする。
