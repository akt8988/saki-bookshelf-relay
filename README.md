# saki-bookshelf-relay

「私の本棚」（akt8988/saki-bookshelf）の登録受け口サーバー。

- `POST /api/bookshelf/submit` — JSON `{"title": "本のタイトル"}` を受け取り、saki-bookshelf リポジトリの `data/pending.json` に追記する
- `GET /health` — 死活確認

## 環境変数
- `GITHUB_TOKEN` — saki-bookshelf リポジトリ限定・Contents読み書きのみの fine-grained PAT
- `GH_OWNER`（省略時 akt8988）、`GH_REPO`（省略時 saki-bookshelf）

登録されたタイトルは、毎晩2時の定期タスクが書誌情報と表紙を調べて本棚へ反映する。
