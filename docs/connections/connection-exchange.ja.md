# つながり交換

[Invitations and local roles](invite-and-roles.ja.md)

明示的な受信 `approve` でも、署名付き所有者同意とともに招待の初回 DID の結び付けを保存します。
既に別の所有者や無効になった接続に結び付いている招待では、元の結び付けを変更せず、別の明示的な
同意で申し込みを承認できます。明示選択の `ConnectionAdmissionReview` は所有者の判断操作中だけ
組み込みの接続情報検査を使います。[受信接続の審査](admission.ja.md#受信接続の審査)を参照してください。

`@acp/core` は `ConnectionRequest`・`ConnectionAccepted`・`ConnectionAck` の型、
大きさと形式の検証、署名・署名検証を公開します。`@acp/runtime` は `ConnectionService`
と暗号化された制御封筒の関数を公開します。永続化・保留内容の検査・人による確認・通信は
呼出側が注入します。`StoredConnectionExchange` が所有者ごとのストアに接続し、
人による確認プロバイダーはホストが供給します。
送信前に所有者の同意を保存し、招待の初回使用では、確認した所有者 DID への結び付け、
limited の同意、承認通知の送信待ちを一度の更新で保存します。招待の保存だけでは受取側の
つながりを作りません。制御通知はタスクの実行とは独立しています。

## 制御通知の形式と永続化の条件

接続の申し込み時刻と既定の14日後の期限は、一度取得した時刻から計算します。ワーカーと CLI が発行するカードも、最大30日を含め同じ方法で有効期間を計算します。

`packages/core/src/connection.ts` は `ConnectionRequest`・`ConnectionAccepted`
（`v: 1`, `protocolVersion: '0.2.0'`）と `ConnectionAck`（`v: 1`）の型と検証を定義します。
マニフェストの版は変えません。申し込みには署名を確認した AgentCard、Unicode のコード
ポイントで240字以内のひとこと、14日以内の期限、任意の招待・元の提案のダイジェストを含めます。
所有者とエージェントの DID が異なる場合は既存の委任署名が必要です。
申し込みと承認のダイジェストは署名を含むオブジェクト全体、招待のダイジェストは
検証済みの招待ペイロードから計算します。招待の表記を変えても同じ識別子になります。

所有者が署名した制御通知を、相手の所有者 DID 宛ての暗号化 SignedEnvelope に入れます。
申し込みの本文は `{ request: Signed<ConnectionRequest>, inviteToken? }`、承認と ACK は
それぞれの署名付きオブジェクトです。イベント名は `CONNECTION_REQUEST`・
`CONNECTION_ACCEPTED`・`CONNECTION_ACK`、経路は `taskId: 'conn_' + requestId`、
`seq: 0` です。ID は英数字・アンダースコア・ハイフンの1〜96文字です。
3種類とも worker の受信経路を使い、タスクの役割・監査の連番・契約・検収は更新しません。

`ConnectionService` は送信前（招待確認を含む）と通常の受信承認前に所有者の確認を要求します。
受信内容には注入された保留・検査の処理が必要です。検証済みの招待は発行側の同意となり、
最初の所有者 DID への結び付けと承認通知を一度に保存します。既定では別の所有者は通常の保留です。
共用招待（`--max-uses N`、N > 1）は発行側の上限まで異なる所有者を結び付け、
上限到達後の新しい所有者には `INVITE_USES_EXHAUSTED` を返します。
同じ所有者による再使用でも同意を更新しません。つながりは期限なしの limited ですが、
タスク実行の承認にはなりません。招待の期限切れ・失効は以後の引換えを止め、既存のつながりは消しません。

永続化ポートは型に記載した一括更新の条件、判断記録・招待の結び付けの保持、解除時の送信待ちの
取消しを実装します。再送は同じ署名付き通知を使います。現在のリレーは封筒 ID の重複を
受け付けないため外側の ID は新しくします。受信承認の適用と ACK をリレーの受領確認より先に保存し、
承認通知の再受信時は元の ACK を再送します。送信できなければ `CONNECTION_DELIVERY_PENDING` です。

runtime・CLI・MCP は所有者ごとの永続化と検査の口を接続しています。リレーには制御通知のルーティングが必要です。

ライブ経路は[接続の受付](admission.ja.md)を参照してください。ライブラリの既定の検査は利用不可です。対話式 CLI ワーカーは表示による検査を行います。

## 接続状態の照会

実行前に同じ requester の鍵で `sealbridge invites list`（または MCP の `acp_list_invites {}`）を呼び、対象の項目の `invites[].alias` で `<invite-alias>` を置き換えます。
`connections confirm-invite <invite-alias> --role requester` の後、必要な間隔で
`connections sync --once --role requester --relay https://relay.sealbridge.dev`
（招待の relay を指定）を実行し、`connections status <invite-alias> --role requester` で照会します。
1回の sync は最大1件の制御封筒を処理するため、必要に応じて繰り返します。常駐プロセスは不要です。
status は JSON を返し、保存済み workerRef または相手の所有者 DID も指定できます。
既定の役割は requester です。alias と保存済み参照は相手の所有者を選ぶため、同じ所有者の
複数の招待は同じ現在の接続を返します。期限切れを含む保存済み参照には既存の InviteStore と
保管方式の検証を適用し、不明な参照は `INVITE_NOT_FOUND` です。ローカルの鍵がない場合は
ファイルを作らず `{"role":"requester","status":"none","state":"none"}` を返します。DID 指定では招待ストアを読みません。

リリース注記：接続名での照会と名前の重複・競合時のエラーは sealbridge npm パッケージの 0.10.3（CLI 0.10.3 以降）から利用できます。
`status` は保存済み招待を削除した後も接続名を受け付けます。名前が重複する場合や、接続と
招待の名前が別の相手を指す場合は明示的に失敗するため、DID または保存済み参照を指定します。

リリース注記：requester の `sync` で `--relay` を省略した場合の既定 relay の利用は sealbridge npm パッケージの 0.10.3（CLI 0.10.3 以降）から利用できます。
requester の `sync` は `--relay` 省略時に設定済みの既定 relay（未設定なら `https://relay.sealbridge.dev`）を使用します。
別の relay に切り替える場合は `--relay` を指定してください。

リリース注記：期限切れの保留中申込（招待が期限切れの場合を含む）を、先に `withdraw` せず新しい招待の `confirm-invite` で直接置き換える機能は sealbridge npm パッケージの 0.10.3（CLI 0.10.3 以降）から利用できます。
招待の期限切れで接続が保留された場合は、同じ相手から新しい招待を受け取り、
`sealbridge accept --paste` で取り込み、
`sealbridge connections confirm-invite <保存済み参照> --role requester` を実行します。
所有者の確認を改めて求め、保存済みの署名付き招待から期限切れを検証できる場合に限って
古い送信申込を一度の書き込みで置き換えます。有効な申込と成立済みの接続は保持します。
古い招待を削除済みで申込自体は期限内の場合は、`connections list` で ID を確認し、
`connections withdraw <requestId> --role requester` で明示的に取り下げてから新しい招待を確認します。
相手の承認後に sync と status を実行してください。接続名による依頼には引き続き `connected` が必要です。

リリース注記：同じ相手・relay の期限切れ招待に明示指定した別名の再利用は sealbridge npm パッケージの 0.10.3（CLI 0.10.3 以降）から利用できます。
明示指定した招待別名は、期限切れ後に同じ所有者 DID・エージェント DID・relay の招待でのみ再利用できます。
古い招待は保管用の別名と元の保存済み参照で残り、その参照が新しい招待に切り替わることはありません。
招待の取り込みだけでは接続や仕事への同意を付与しません。

リリース注記：保存済みの期限切れ送信申込の明示取り下げは sealbridge npm パッケージの 0.10.3（CLI 0.10.3 以降）から利用できます。
送信申込自体が期限切れでも、
`connections status <相手の所有者DID> --role requester` で保存済みの `requestId` を確認し、
`connections withdraw <requestId> --role requester` を実行して所有者の確認に答えることで取り下げられます。
期限切れ申込は `list` に表示されない場合があります。
新しい招待を受け取って取り込み、その新しい保存済み参照を正確に指定して
`connections confirm-invite <保存済み参照> --role requester` で改めて同意してください。
古い記録にエージェント ID がない場合や、同じ相手の所有者がエージェントの鍵を更新した場合にも使えます。
自動置換時の照合は変わりません。相手の承認後、sync と status で両側が `connected` になったことを確認します。
取り下げられるのは保存されている申込だけで、存在しない申込を復元する操作ではありません。

`WorkerTrustStore.connectionStatus(peerOwnerDid): ConnectionStatus` は所有者ごとの
記録を一度読み、ストアに注入した時計で判定します。照会では受信・送信・削除・内容の検査・
タスクを開く操作・同意の変更をしません。受信した制御通知の適用には別途 sync を実行します。
返り値は `peerOwnerDid`、従来の `state`（none/pending/connected/blocked）と次の `status` です。

| status          | ローカルの記録                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `none`          | 申し込みも成立済みの接続も保持していません。                                                                        |
| `pending_peer`  | 送信側の同意を保存し、相手の承認はローカルに未適用です。未送信や相手側の検査・審査待ちも含みます。                  |
| `pending_owner` | 受信した申し込みの検査または所有者の審査待ちです。                                                                  |
| `connected`     | ローカルの limited 接続です。送信した申し込みでは相手の署名付き承認を適用し、ACK の送信待ちを同時に保存しています。 |
| `inactive`      | ローカルで交換を無効にした記録です。拒否・取り下げ・接続解除を含み、具体的な理由は保存していません。                |
| `expired`       | 未接続の有効な申し込みが元の期限に達しました。                                                                      |
| `blocked`       | ローカルで相手をブロックしています。                                                                                |

成立済みの接続またはブロックを履歴より優先します。それ以外では現在の送信申し込み、
受信申し込み、最後に保持した交換の順で選びます。記録がある場合は `requestId`・`direction`・
`createdAt`・`expiresAt`・`connectionId`・`connectedAt` を返します。時刻は epoch ミリ秒です。
一致する承認済み交換を保持している場合、`acknowledgementPending` は送信側では ACK の
送信待ち、受信側では相手からの ACK 待ちを示します。送信側の `false` は ACK の送信記録で、
相手の受領の証明ではありません。交換記録を削除した後はこの項目を省略し、省略は ACK の
確認を意味しません。成立済みの接続は招待や申し込みの期限切れ後も維持します。

プロトコルに相手側の拒否通知はなく、相手が拒否・ブロックしても送信側は申し込みの期限まで
`pending_peer` のままの場合があります。照会では期限切れの記録を変更せず、既存の更新時の
削除処理で消します。そのため `expired`・`inactive` の詳細は保持中だけ照会でき、削除後は
接続やブロックが残らなければ `none` です。永続的な試行履歴ではなく現在の観測を返します。
version 1 と制御交換記録のない version 2 のファイルも読み取り、存在する記録だけを返します。
保存形式・通信形式・MCP の道具は変更せず、relay の配備は不要です。
