# 分层贴纸套件工作台

供馆校工作台验收一套虚构的分层贴纸。分装材料可以来自不同的批次，只有实际收到的原件和工作台版号匹配，再核对部件位置、上下层支撑与试贴时的动作，才可出具交接凭据。

使用 `npm run build` 编译，`npm test` 运行测试，`npm run acceptance` 复核一次从收件、拼装到凭据查阅的流程。编译后使用 `node dist/src/main.js help` 查看所有命令。功能使用合成图层和本地文件。

## 来件和工作台

`pack` 从描述文件生成层文件，`inspect` 可查版号、层次和部件。每层的描述包含 edition、layer 和 pieces。部件包含 id、x、y、width、height 和 under，第一层没有下方支撑件时 under 为 0。工作台说明含 edition、width、height 及分层 required，标明必须拼装的部件号。

到件清单的每项有 serial、claimedLayer、claimedEdition、file。`inventory` 区分正确到件、内容冲突、旧版和缺件。`pack-lot` 将原件按目录装箱，`lot` 对照目录和实际字节。目录完整但来件未收全时，已完成原件和截断原件的范围分别列出。

## 试贴和复检

`trial` 根据工作台、原件和试贴动作回查是否能拼装。试贴依次登记 index、participant、kind、layer、piece 和 fingerprint。kind 为 place、review 或 remove。试贴采用的原件应与本轮选择一致。部件撤下后重新安装，需要新的复检。`rework` 可查导致其他层暂时无法继续的上游缺件。

`issue` 仅签发已完成的试贴凭据。`verify` 独立打开并复算。用 `area` 查验这些部件的原始覆盖，用 `surface` 查看试贴成品的实际最上层，用 `pick` 查位置下的部件。用 `compare` 或 `review-change` 对比新旧版。每版的实际来件与试贴都独立保留。

独立复检时，记录核查的人、对应的试贴动作及层原件。用 `reinspect` 整理每件的独立复检结果。`send-show` 只放行已独立复检的展示材料，`receive-show` 可以按接收点打开交接件并核对结果。摘要校验用于发现来件变化。

## 旧版暂借排练

新版布置已定但正式原件未到齐时，试贴员可凭工作台登记的借用许可先排演。许可文件含 id、edition（新版）、participant、source（来源旧版）和 allow；allow 逐层列出 serials，只有这些原件可以暂借，且每个收件号只能出现在一层。

`borrow BOARD ARRIVALS PERMIT PARTICIPANT` 只做清点，不改动来件。新版原件优先：某层已有同版原件时绝不借用；只有该层尚无新版原件、且许可范围内的旧版原件完整、未重名、标签与文件相符时才登记借用。输出中：

- `borrowed` 记录实际借出的层、收件号、版号和摘要；
- `unavailable` 逐件说明许可原件缺失、损坏、重名或标签不符；
- `shifted` 列出旧版原件与新版同编号部件相比下层支撑或外形发生变化的位置（需该层已有新版原件可比）；
- `categories.rehearsal` 为可临时排练的部件（来自暂借原件），`categories.display` 为已由新版原件支撑的部件，`categories.retrial` 为下层借用或拼装未通过、须重新试贴的部件。

`rehearse` 在借用结果上复核试贴动作。`issue-rehearsal BOARD ARRIVALS PERMIT PARTICIPANT ACTIONS DESTINATION` 仅在本轮确有借用且复核通过时签发排练凭据。该凭据以独立格式（KRR1）封装许可、实借原件和试贴记录，可脱离输入目录复算；它始终是临时凭据，`reinspect` 和 `send-show` 都不会据此给出展示资格。

新版原件到货后，已签发的排练凭据仍可 `verify` 回查当时借用的原件。`promote RECEIPT ARRIVALS` 逐件比对：只有每件自身的版层和其下所有支撑都已由实际新版原件替代、且下层支撑与外形未变、新版拼装完整通过时，`displayEligible` 才为真；否则相应部件进入 `retrial` 并说明原因。

`rebind RECEIPT ARRIVALS PARTICIPANT DESTINATION` 通过晋升核对后，才把排练动作改挂到新版原件上并签发正式凭据；核对不通过会拒绝。`ledger RECEIPT...` 可异地同时读取新旧两版凭据（含排练凭据）的试贴位置、下层支撑和实际采用的收件号。旧版正式凭据格式不变，原有接收端重开仍给出当时结果。
