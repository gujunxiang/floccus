# Chrome / Edge 书签同步机制与 floccus 架构对照

> 调研日期：2026-12-05  
> Chromium 代码基线：`chromium/src@386667e1267888cedc25265d5e07dbb5d7dde3f4`（`main`）  
> floccus 代码基线：`3d954811`（v5.14.2）  
> 范围：Chrome / Edge 的书签同步数据模型、删除与冲突语义、重试幂等和排序；以及 floccus 当前实现的逐点对照与改造建议。  
> 不在范围：Google / Microsoft 生产服务端的内部实现、未公开的容量与保留期参数。
>
> 注：第 5–9 章描述改造前的 `3d954811` 基线；第 10 章记录本次工作区的实施状态。

## 0. 结论摘要

1. **Chrome Sync 同步的是“带身份的实体图”，不是一份书签文件。** 普通书签/文件夹跨客户端的主身份是不可变 UUID，配合 `client_tag_hash`、server ID、per-entity version、tombstone 和 progress marker 工作。URL 不是主键，相同 URL、不同 UUID 的书签可以合法共存。
2. **“整文件快照”本身不是 floccus 的根本错误。** Chrome 的初次同步 `MergeFullSyncData` 同样会拿到整体状态再做合并。真正的问题是 floccus 把“文件快照差异 + 本机 cache”当成唯一共同祖先，同时缺少稳定 UUID、per-entity version、tombstone / change journal，并且把“cache 为空”直接解释成“初次合并”。
3. **Chrome 的初次合并也不是普通故障恢复机制。** 官方 Model API 明确说明：metadata 被清空后，来自其他客户端的实体会被当成“本地实体”；初次合并又不提供 tombstone，因此在其他客户端已删除的条目可能被复活。floccus 的 `Merge` 同样没有 tombstone；改造前它由空 cache 自动触发，现已把“从未同步”“显式 reset”和“cache 丢失”分开，cache 丢失不再自动 Merge。
4. **错误恢复不得清空同步状态。** 改造前生产路径的 `CancelledSyncError`（E026）会走到 `clearContinuation() + init()`，而 `init()` 会清空 cache 和 mappings；现在失败路径只持久化最后的进度并保留 cache、mappings 和 continuation，显式 reset 是唯一清空入口。
5. **Edge 可以确认复用了 Chromium 的 `components/sync` 客户端栈，但不能据此推断 Microsoft 服务端的 tombstone、version 和冲突策略。** Edge 的冲突、删除保留期、并发 Commit 排序等细节没有公开 primary source，本文明确标为未公开。

证据标记：

- `[已确认]`：来自 Chromium/Edge 官方文档、Chromium 源码，或 floccus 当前源码/测试。
- `[推断]`：由已确认的代码路径或协议语义推导，但没有直接测试或公开规范逐字确认。
- `[未公开]`：没有可引用的 primary source；不把推测写成事实。

---

## 1. 问题边界与方法

本调研只回答三类问题：

1. Chrome / Edge 在客户端侧如何表示书签身份、删除、版本和冲突？
2. floccus 当前的“文件快照 + 本地 cache + continuation”模型与它差在哪里？
3. 对 Git / WebDAV / S3 这类没有中心实体数据库的后端，哪些机制可以模拟，哪些不能直接照搬？

证据使用原则：

- Chromium 的客户端源码是公开的；Google 的生产 Sync 服务端不是 Chromium 仓库的一部分。因此本文能证明“客户端如何请求、如何处理响应”，不能证明“服务端一定如何裁决两个并发 Commit”。
- Edge 是基于 Chromium 的浏览器，官方故障文档中出现了 `components/sync/driver/data_type_manager_impl.cc` 这样的 Chromium 源码路径，可以作为客户端栈复用的强证据；但 Microsoft 的服务端协议扩展没有公开。
- floccus 的事实以当前 `HEAD` 的代码和测试为准；仓库历史设计文档只作背景，不作为外部事实来源。

---

## 2. Chrome Sync 的数据模型

### 2.1 同步单位是 entity，不是文件

`[已确认]` Chromium 的 `SyncEntity` 是同步协议中的基本单位，包含：

| 字段 | 作用 |
|---|---|
| `id_string` | 新建 Commit 中是客户端临时 ID；成功后 server 在 CommitResponse 中返回正式 ID；GetUpdates 中始终是 server ID。 |
| `parent_id_string` | 旧客户端兼容的父 ID；M99 之后主要写给旧客户端，现代书签用 `BookmarkSpecifics.parent_guid`。 |
| `version` | server 维护的单调递增 revision；Commit 中作为 base version，新建实体为 0。 |
| `deleted` | 显式 tombstone；删除不是“从列表里消失”。 |
| `specifics` | 类型相关数据；书签在 `BookmarkSpecifics` 中放 URL、标题、GUID、父 GUID、排序位置等。 |
| `client_tag_hash` | 客户端定义、按账号唯一的稳定实体 tag 的哈希；用于跨客户端识别同一实体。 |
| `server_defined_unique_tag` | server 创建的永久节点 tag，例如 Bookmark Bar、Other Bookmarks、Mobile Bookmarks。 |
| `originator_cache_guid` + `originator_client_item_id` | Commit 响应丢失时，把原实体和已提交版本重新关联；旧书签也用它推导 UUID。 |

来源：Chromium `components/sync/protocol/sync_entity.proto`（commit `386667e1`），尤其 L19-L28、L30-L69、L101-L116、L137-L168、L177-L203、L211-L227。

`[已确认]` 书签的跨客户端身份是 `BookmarkSpecifics.guid`：

- M81 引入，注释明确写的是 “globally unique and immutable ID”；
- M94 引入 `parent_guid`、`type`、`unique_position`；
- 普通书签/文件夹默认生成随机 UUID v4；永久文件夹使用固定 UUID。

来源：`components/sync/protocol/bookmark_specifics.proto` L56-L90；`components/bookmarks/browser/bookmark_uuids.cc` L19-L31。

结论：**URL 不是 bookmarks 的主键。** 同一个 URL 可以被两个不同 UUID 的书签同时保存；Chrome 不保证 URL 全局唯一。初次合并的单元测试也明确保留了“相同 URL、不同 UUID”的两条书签（`bookmark_model_merger_unittest.cc` L1878-L1928）。

### 2.2 本地元数据必须和数据一起原子持久化

`[已确认]` USS（Unified Sync and Storage）要求每个 entity 有一份 `EntityMetadata`，每个数据类型有一份 `DataTypeState`，并且 metadata 必须和本地数据在同一次写入中持久化。

`EntityMetadata` 的关键字段：

- `client_tag_hash`
- `server_id`
- `is_deleted`
- `sequence_number`：每次本地变化递增；
- `acked_sequence_number`：最后一次成功提交的 sequence；
- `server_version`：本地变化所基于的 server version；
- `unique_position`。

`DataTypeState` 的关键字段：

- `progress_marker`：该数据类型从 server 收到的最新进度标记；
- `initial_sync_state`：初次下载/合并是否完成；
- `cache_guid`：标识提交客户端，也是 `originator_cache_guid` 的来源；
- 其他类型上下文和加密信息。

来源：`components/sync/protocol/entity_metadata.proto` L21-L75；`components/sync/protocol/data_type_state.proto` L19-L64；官方 Model API “Storage” 一节。

官方文档强调：如果数据写入和 metadata 写入分成两次，崩溃可能造成“变化永远不会同步”或“同一实体被提交多次而重复”。这是 Chrome 能够安全重试的基础。

### 2.3 progress marker 是 opaque token

`[已确认]` `DataTypeProgressMarker` 由 `data_type_id` 和一个对客户端不透明的 `token` 组成。空 token 表示该数据类型第一次同步；之后客户端必须把 server 在 `GetUpdatesResponse` 中返回的 token 原样保存并在下次请求中带回。

这不是简单的“最后更新时间”：协议允许服务端用向量时钟、分片时间戳或其他内部状态来实现。客户端不得自行生成或比较这个 token。

来源：`components/sync/protocol/data_type_progress_marker.proto` L14-L42。

对 floccus 的启示：文件后端需要一个**不透明的 snapshot revision**（Git OID、ETag、manifest revision），而不是用文件 mtime 或内容 hash 猜“谁更新”。

---

## 3. Chrome Sync 的同步流程

### 3.1 正常周期：先 GetUpdates，再 Commit

`[已确认]` `Syncer::NormalSyncShare()` 的顺序是：

1. 如果 nudge tracker 认为需要下载，先 `DownloadAndApplyUpdates()`；
2. 下载可以分页，全部下载完后再统一应用；
3. 然后 `BuildAndPostCommits()`，循环提交直到没有更多本地变化。

来源：`components/sync/engine/syncer.cc` L168-L186、L217-L272、L274-L313。

`[已确认]` Commit 响应中的 entry 数量必须和请求严格一致；否则视为协议错误。每个 entry 成功时返回 server ID 和 version；失败可能是 `CONFLICT`、`INVALID_MESSAGE`、`OVER_QUOTA` 或 `TRANSIENT_ERROR`。

来源：`components/sync/engine/commit.cc` L198-L207；`components/sync/protocol/sync.proto` L320-L354。

收到 `CONFLICT` 时，客户端不会在 Commit 响应里直接做字段合并，而是记录“该数据类型需要重新同步”，下一次 GetUpdates 必须包含该类型。来源：`commit.cc` L218-L234；`components/sync/engine/cycle/data_type_tracker.cc` L242-L244、L300-L307。

### 3.2 新建、重试与去重

`[已确认]` 对新建实体：

- Commit 的 `id_string` 使用客户端生成的稳定 ID；
- 成功后 server 返回正式 server ID；
- `client_tag_hash` 在初次创建时发送，后续更新中被忽略；
- 书签的前端会自己生成 ID，注释明确说明这是为了 Commit 响应丢失、跨重启重提时不会创建第二个书签。

来源：`components/sync/engine/commit_contribution_impl.cc` L230-L303；`components/sync/protocol/sync_entity.proto` L19-L28、L177-L203。

`[已确认]` Commit 响应丢失后的恢复路径有专门的回归测试：server 已经接受创建，但客户端没收到响应；之后客户端收到带正式 server ID 的 GetUpdates 时，会通过 client tag / `originator_cache_guid` / `originator_client_item_id` 找到原实体，只更新 server ID，不创建第二个节点。来源：`components/sync_bookmarks/bookmark_remote_updates_handler_unittest.cc` L1150-L1218。

更新侧还有三层去重：

1. 先按 server ID；
2. 再按 `client_tag_hash`；
3. 再按 `originator_client_item_id`；

同一键保留 version 不更旧的条目。来源：`components/sync/engine/data_type_worker.cc` L883-L898、L1113-L1214。

因此 Chrome 保证的是：**同一实体不因重试/更新变成两个实体**；它不保证“相同 URL 只保留一条书签”。

### 3.3 初次启用：MergeFullSyncData

`[已确认]` `MergeFullSyncData` 只在某个数据类型第一次启用时调用一次。server 会把该类型的所有数据下载下来，**过滤掉 tombstone**，因此 bridge 收到的实体不会是 `ACTION_DELETE`。

bridge 要做的是：

- 远端有、本地没有：写入本地；
- 本地有、远端没有：通过 `Put` 作为本地新建上传；
- 两边都有：决定采用哪一份（或合并），然后同步更新本地模型和 sync metadata。

来源：官方 Model API 的 `MergeFullSyncData` 一节。

`[已确认]` 官方文档同时给出了一个关键警告：

> 如果 sync 被禁用、metadata 被清空，来自其他客户端的实体会在下一次启动时表现为“本地实体”；由于初次合并不提供 tombstone，如果该实体在另一个客户端已被删除，就可能被复活。

这不是实现漏洞，而是“初次合并 + 无 tombstone”的语义边界。Chrome 通过 UUID、metadata 和“只在首次启用时调用一次”来限制它，但它仍然不是通用的故障恢复机制。

`[已确认]` 书签的 `BookmarkModelMerger` 合并策略：

- 先按 UUID 在全树中匹配；
- UUID 匹配失败后，才用语义匹配作为兜底；
- 语义匹配要求同一父节点下、类型相同：文件夹按标题，书签按标题 + URL；
- 语义匹配成功后，会把本地 UUID 替换成远端 UUID；
- 本地 UUID 相同但类型或 URL 不兼容时，本地节点会换一个随机 UUID，避免把两个不同对象强行视为同一实体。

来源：`components/sync_bookmarks/bookmark_model_merger.cc` L149-L179、L521-L541、L653-L731、L898-L945、L992-L1022。

这说明 Chrome 的初次合并也依赖身份：**UUID 优先，URL/标题只是 legacy/initial 的 fallback，而且只在对应父节点下使用。**

### 3.4 删除：显式 tombstone

`[已确认]` 删除通过 `SyncEntity.deleted = true` 表达，而不是“列表里没有”。服务端把 tombstone 作为实体更新返回；客户端在 `ApplyIncrementalSyncChanges` 中把它当作删除处理。

来源：`components/sync/protocol/sync_entity.proto` L137-L139；官方 Model API 的 `ApplyIncrementalSyncChanges` 示例。

`[已确认]` 远端父文件夹的 tombstone 会递归移除该节点的所有子节点和 tracker 条目，然后从本地书签模型删除整个本地子树。来源：`components/sync_bookmarks/bookmark_remote_updates_handler.cc` L579-L600、L725-L738。

`[推断]` 如果父文件夹本身没有本地未提交修改，但某个子项有本地 pending 修改，收到父 tombstone 后现有路径会连同子树一起删除，没有为子项单独进入 `ProcessConflict()`。这次调研没有找到“父 tombstone + 子项本地 pending 修改”的专门测试，因此把组合场景标为推断，而不是已证实。

`[未公开]` Chrome Sync 服务端对 tombstone 的保留期、GC 策略和跨数据中心复制细节。客户端源码只能证明“存在 tombstone 且客户端依赖它”，不能证明“tombstone 永久保留”。

### 3.5 冲突解决：不是 mtime LWW，也不是字段级 merge

`[已确认]` Chrome 的冲突发生在“本地有 pending commit，同时收到同一实体的远端更新”时。书签客户端的 `ProcessConflict()` 分支如下：

| 本地状态 | 远端更新 | 处理 | 结果 |
|---|---|---|---|
| 已删除 | 也是 tombstone | 移除 tracker | 两边都删除 |
| 有 pending 修改 | 远端 tombstone | 记录已收到远端更新，但保留 pending commit | **local wins** |
| 本地删除 | 远端数据等于 base data | 视为 no-op，忽略远端 | **local deletion wins** |
| 本地删除 | 远端是真实更新 | 移除旧 tracker，执行 `ProcessCreate` | **remote wins**，恢复实体 |
| 非删除 | 两边数据完全相同 | `RecordForcedRemoteUpdate` | 没有真实冲突 |
| 非删除，有本地修改 | 远端等于 base data | 忽略远端，但推进 server version | **local wins** |
| 非删除，两边都改且不同 | 远端真实更新 | `ApplyRemoteUpdate` + `RecordForcedRemoteUpdate` | **remote wins 整个 specifics** |
| 任意 | 找不到父实体/父节点 | 记录 problem，忽略远端 | **local wins**，避免孤儿 |

来源：`components/sync_bookmarks/bookmark_remote_updates_handler.cc` L619-L720。

因此可以确认：

- Chrome 不比较 `mtime` 来决定胜负；
- 不做字段级 merge；
- 非删除冲突时，远端标题、URL、父 GUID、unique position 作为一个整体覆盖本地；
- 官方 Sync Data Best Practices 也明确说，冲突结果只能是“保留本地 pending change”或“完全应用远端 update”，当前不支持 merge；并且不建议在 `ApplyIncrementalSyncChanges` 中再做自定义合并或重新上传，否则可能产生 ping-pong。

注意这里的“remote wins”是**客户端在已看到远端更新时的处理结果**，不等于“服务端对两个并发 Commit 的最终排序”。协议只说 base version 不匹配时 *可能* 返回 `CONFLICT`，而且注释明确写了“不保证，且大多数数据类型尚未实现”（`sync_entity.proto` L55-L60）。生产服务端如何排序并发 Commit，属于 `[未公开]`。

### 3.6 移动与排序

`[已确认]` 书签移动不是“删除再创建”，而是同一个实体修改：

- `BookmarkSpecifics.parent_guid`；
- `BookmarkSpecifics.unique_position`；
- 实体 UUID 不变。

`[已确认]` `unique_position` 表示相对位置，而不是目标 index。官方设计文档明确说明：移动一个元素理论上只需提交该元素，不需要重写所有兄弟的编号；位置后缀由 `client_tag_hash` 派生，用来保证不同实体的位置不相等。

来源：Chromium `components/sync/protocol/bookmark_specifics.proto` L72-L90；官方 “Chrome Sync Unique Position API”；`components/sync/base/unique_position.h/.cc`。

`[已确认]` Commit 和远端应用的顺序都遵循：

- 非删除变化先于删除；
- 父节点先于子节点；
- 删除最后处理。

来源：`components/sync_bookmarks/synced_bookmark_tracker.cc` L411-L423、L594-L621；`bookmark_remote_updates_handler.cc` L381-L468。

这套顺序保证：创建子项时父项已经存在；删除父项时可以安全递归处理子树；遇到缺失父节点时可以选择忽略远端更新而不是制造孤儿。

---

## 4. Microsoft Edge 能确认什么

### 4.1 客户端栈

`[已确认]` Microsoft 官方文档说明 Edge sync 适用于 Microsoft Edge on Chromium 77 或更高版本，可同步 Favorites、Passwords、Addresses、Settings、Extensions、Open tabs、History 等。

来源：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-enterprise-sync>

`[已确认]` Edge 官方故障排查文档中：

- 使用 `edge://sync-internals` 查看 Sync Node Browser、Type info、Environment Info；
- 错误信息出现 `../../components/sync/driver/data_type_manager_impl.cc`；
- 服务端 endpoint 示例为 `https://edge.microsoft.com`。

来源：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-troubleshoot-enterprise-sync>

这足以证明 Edge 客户端至少复用了 Chromium `components/sync` 的诊断/数据类型管理栈。它**不能**证明 Microsoft 服务端采用与 Google 相同的 tombstone 保留期、version 冲突检测或并发 Commit 排序。

### 4.2 数据保护与部署范围

`[已确认]` Edge 官方 FAQ：

- 传输使用 TLS 1.2 或更高；
- 所有数据类型在 Microsoft 服务中静态加密，使用 AES128；
- 除 Open tabs 和 History 外，其他数据类型在离开设备前还会用 Azure Information Protection 管理的密钥加密；
- Edge sync 不属于 Enterprise State Roaming（ESR）；
- 不支持与 Edge Legacy / IE 同步；
- GCC High、Azure Government DoD、21Vianet 环境不支持。

来源：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-enterprise-sync-faq>

`[已确认]` Edge 采用 Chromium 后，sync 与 Windows 的 Enterprise State Roaming 机制脱钩，成为跨平台能力。来源：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-enterprise-state-roaming>

### 4.3 Edge 未公开的部分

`[未公开]` 以下内容没有找到 Microsoft primary source：

- Edge 服务端如何表示 bookmarks 的 tombstone、保留多久、何时 GC；
- Edge 对两个客户端并发 Commit 的最终排序/覆盖策略；
- Edge 是否对 Chromium 的 `SyncEntity` 协议做了服务端扩展；
- Edge 的冲突解决是否与 Chromium 客户端默认分支完全一致。

因此，**不能把 Chrome 的客户端冲突矩阵直接当成 Edge 服务端行为**。本文对 Edge 的建议只基于“Chromium 客户端模型 + 文件后端可实现的机制”，不假设 Microsoft 内部实现。

---

## 5. floccus 当前实现

### 5.1 主流程

`Account#sync()` 的路径是：

1. 取本机 cache tree；
2. `chooseStrategy()` 选择同步策略；
3. `Default` 策略用 cache 作为共同祖先，分别扫描 local 和 server；
4. 执行 plan；
5. 持久化 cache、mappings、continuation。

`chooseStrategy()` 的关键代码：

```ts
if (!cacheTree.children?.length) {
  Logger.log('Using "merge default" strategy (no cache available)')
  return { strategyClass: MergeSyncProcess }
}
```

以上为改造前逻辑；现行逻辑见第 10 章。来源：`src/lib/Account.ts` 的 `Account#chooseStrategy()`。

这意味着“cache 为空”同时覆盖了：

- 第一次同步；
- 用户显式 reset 后的第一次同步；
- 因错误/迁移/存储损坏导致的 cache 丢失；
- `[推断]` 合法但确实没有任何书签的账号（root 的 `children` 为空）。

代码没有用一个独立的 `hasSynced` / `cacheGeneration` 区分这些情况。

### 5.2 Default：cache 是唯一共同祖先

`[已确认]` `Default#getDiffs()` 用同一个 `cacheTreeRoot` 分别构造两个 Scanner：

- `cache -> local`；
- `cache -> server`。

来源：`src/lib/strategies/Default.ts` 的 `Default#getDiffs()`。

`[已确认]` `Scanner#diffFolder()` 的删除/创建规则：

- cache 里有、新树里没有 → `REMOVE`；
- 新树里有、cache 里没有 → `CREATE`。

来源：`src/lib/Scanner.ts` 的 `Scanner#diffFolder()`。

因此，只要 cache 丢失，服务端仍然存在、但本地没有的条目就会被解释为“本地新建”，而不是“服务端删除”。这就是“删除复活”和“重复条目”的直接代码路径。

### 5.3 空 cache → Merge：与 Chrome 初次合并形似，但语义不同

`[已确认]` `MergeSyncProcess`：

- 没有 cache，直接把两棵树互相扫描；
- 注释明确写 “This is a copy of DefaultSyncProcess#reconcileDiffs without anything involving REMOVEs”；
- 两侧都存在但内容不同时，如果目标是 server，则 server 版本获胜；
- 没有删除动作，只有 CREATE / UPDATE / MOVE / REORDER。

来源：`src/lib/strategies/Merge.ts` 的 `Merge#reconcileDiffs()`。

`Merge` 的匹配谓词是 `canMergeWith()`：

- Bookmark 按 URL；
- Folder 按标题。

来源：`src/lib/Tree.ts` 的 `canMergeWith()`。

所以它和 Chrome 的初次合并有本质差异：

| | Chrome MergeFullSyncData | floccus Merge |
|---|---|---|
| 触发条件 | 数据类型第一次启用，且 metadata 状态明确 | 任何时候 cache 为空 |
| 身份 | UUID 优先，语义匹配 fallback | 本机 ID / mappings，fallback 是 URL / 标题 |
| 删除 | 不提供 tombstone，但有 UUID/metadata 保护 | 完全忽略 REMOVE |
| 冲突 | 有明确的 client-side conflict 分支 | 两侧 UPDATE 时 server 整体胜出 |
| 结果 | 首次合并 | 可能被当作“初次合并”来修复任意 cache 丢失 |

`[已确认]` floccus 自己的测试也承认 reset 会丢失待同步删除：显式 reset 后，下一次 Merge 会把只存在于 server 的 `gone` 重新恢复到本地。来源：`src/test/p0_transient_state.test.js` 的 “should reinitialize cache and mappings on an explicit reset”。

这说明“空 cache → Merge”不能作为普通的故障恢复路径。它应该是**显式的 initial merge / reset**，而不是任何空 cache 的默认行为。

### 5.4 文件格式与身份

`[已确认]` XBEL 序列化只输出当前树中的 `bookmark` / `folder`，并写入数值 `id` 属性；HTML 写入 `ID` 属性。两者都没有：

- tombstone；
- per-entity version；
- 删除时间；
- 父 UUID；
- 全局不可变 UUID。

来源：`src/lib/serializers/Xbel.ts` 与 `src/lib/serializers/Html.ts` 的序列化实现。

`[已确认]` 对于没有 ID 的条目，`assignDerivedIds()` 会：

- Bookmark 从 URL 派生；
- Folder 从 parent id + title 派生；
- 加上同 key 的出现序号来区分重复项。

来源：`src/lib/serializers/DerivedIds.ts` 的 `assignDerivedIds()`。

这带来两个直接后果：

- URL 改变、文件夹改名或移动会变成新的 ID，同步看到的是 REMOVE + CREATE；
- 外部程序重写 XBEL/HTML、剥掉 ID 后，即使原来有稳定 ID 也会退回内容派生 ID。

`[已确认]` floccus 的 `Default` 还明确把“书签 URL 改变”当成重建而不是更新，以适配 Nextcloud Bookmarks 的唯一性约束。来源：`src/lib/strategies/Default.ts` 的 `Default#reconcileDiffs()`。

这与 Chrome 的“UUID 不变，URL 是实体字段”模型相反。对于文件后端，URL 不是稳定身份；它只是内容。

### 5.5 错误恢复与 continuation

`[已确认]` 当前 `Account#sync()` 的 `keepsContinuation` 白名单包括：

- `InterruptedSyncError`
- `NetworkError`
- `LocalFolderNotFoundError`
- 四个 failsafe 错误
- `GitPushError`
- `FileUnreadableError`
- `XbelParseError`
- `ResourceLockedError`
- `RemoteFileChangedError`

来源：`src/lib/Account.ts` 的 `Account#sync()` 错误处理（改造前）。

这比历史设计草案中的白名单更完整，说明“文件后端瞬时错误应保留状态”的方向已经部分落地。

但当前表达式是：

```ts
].includes(e.code) && (!isTest || e.code !== 26)
```

来源：`src/lib/Account.ts` 的 `Account#sync()` 错误处理（改造前）。

按这个表达式：

- 生产环境 `isTest === false`：`(!isTest || ...)` 为 `true`，E026 不在白名单中，因此 `keepsContinuation === false`；
- 测试页面 `isTest === true`：E026 的第二个条件为 `false`，反而会保留。

这与 `p0_transient_state.test.js` 中 “cancelled sync should keep cache, mappings and continuation” 的测试意图不一致。`[推断]` 这看起来像一个条件写反/测试环境特判的问题，建议单独确认；不应在文档中直接断言设计意图。

`[已确认]` 一旦 `keepsContinuation === false`，代码执行：

```ts
await this.clearContinuation()
await this.init()
```

来源：`src/lib/Account.ts` 的 `Account#sync()` 失败分支（改造前）。

而 `BrowserAccount#init()` 和 `NativeAccount#init()` 都会调用 `initMappings()` + `initCache()`：

- `src/lib/browser/BrowserAccount.ts` 的 `BrowserAccount#init()`；
- `src/lib/native/NativeAccount.ts` 的 `NativeAccount#init()`。

因此，这个分支会清空 cache 和 mappings。下一次同步就看到空 cache → `Merge` → 服务端-only 条目被恢复，删除被丢失。

`[已确认]` `Account#reset()` 是显式 reset 路径，会清空 cache、mappings 和 continuation，并带有注释“Only an explicit reset does this”。来源：`src/lib/Account.ts` 的 `Account#reset()`。

问题不在于存在 reset，而在于**错误路径复用了 init/reset 的清空效果**。

### 5.6 文件后端的条件写

`[已确认]` Git 已经有比较完整的 conditional write：

- `expectedRevision` 是 `onSyncStart` 时读到的远端 tip；
- commit 以 `expectedRevision` 为 parent；
- push 前检查 remote head；
- 非 force push 本身是 compare-and-swap；
- push 被拒会抛 `RemoteFileChangedError`，不会 force 覆盖。

来源：`src/lib/adapters/Git.ts` 的 `onSyncStart()` / `onSyncCommit()`。

`[已确认]` S3 已经把 ETag 用作条件写：

- 下载时保存 `remoteEtag`；
- 上传时带 `If-Match`，不存在时用 `If-None-Match: *`；
- 412 转为 `RemoteFileChangedError`。

来源：`src/lib/adapters/S3.ts` 的 `onSyncStart()` / `onSyncCommit()`。

`[已确认]` WebDAV 当前主要是：

- 锁文件 + `Last-Modified` 租约；
- `onSyncCommit()` 用 PUT 上传整个 XBEL/HTML；
- 没有看到 ETag / `If-Match` 作为写前置条件。

来源：`src/lib/adapters/WebDav.ts` 的 `onSyncStart()` / `onSyncCommit()`（改造前）。

所以三种文件后端的并发安全性并不相同：

| 后端 | 读 revision | 写条件 | 现状 |
|---|---|---|---|
| Git | commit OID | parent + non-force push | 较强 |
| S3 | ETag | `If-Match` / `If-None-Match` | 较强（服务端支持时） |
| WebDAV | 无明确 ETag 条件 | 锁文件 + PUT | 仍有覆盖窗口 |

### 5.7 冲突与排序现状

`[已确认]` `Default` 的 `masterLocation` 是 `LOCAL`。来源：`src/lib/strategies/Default.ts` 的 `masterLocation` 与 `Default#reconcileDiffs()`。

在 `reconcileDiffs()` 中，当两边都更新同一实体时：

```ts
if (concurrentUpdate && targetLocation === this.masterLocation) {
  // Updated both on target and sourcely, source has precedence: do nothing sourcely
  return
}
```

来源：`src/lib/strategies/Default.ts` 的 `Default#reconcileDiffs()`。

由于 target 是 LOCAL 时 source 是 SERVER，跳过来自 server 的更新；而 target 是 SERVER 时 source 是 LOCAL，会把本地更新提交到 server。因此 `Default` 的实际结果是 **local wins**。

`Merge` 则在两边 UPDATE 且目标是 server 时直接跳过 source（本地）更新，让 server 版本保留，即 **server wins**。来源：`src/lib/strategies/Merge.ts` 的 `Merge#reconcileDiffs()`。

这导致同一产品在不同策略下冲突语义不一致：

- 正常 `default`：本地优先；
- 空 cache 的 `merge`：服务端优先。

`[已确认]` 排序方面，floccus 用 REORDER action 重新表达文件夹顺序；`Default` 还有并发 append/reorder 的协调逻辑。来源：`src/lib/strategies/Default.ts` 的 `Default#planStage3()` / `Default#executeReorderingStage()`。

它没有 Chrome 那种 per-entity `unique_position`；文件后端仍然是一次性写入整个文件夹顺序。

---

## 6. 对照与根因

### 6.1 对照表

| 维度 | Chrome Sync | floccus |
|---|---|---|
| 同步单位 | entity | 整棵树 / 文件快照 |
| 跨客户端身份 | 不可变 UUID + client tag | 本地 ID + mappings；文件无 ID 时用 URL/标题派生 |
| 删除 | 显式 `deleted` tombstone | 从当前树中消失，由 cache diff 推断 |
| 版本 | per-entity server version | 文件夹子树 hash + 本机 cache；没有 per-entity version |
| 增量游标 | opaque progress marker | cache tree + mappings + continuation |
| 初次合并 | 只调用一次 `MergeFullSyncData`，过滤 tombstone | 任意空 cache 自动进入 `Merge`，忽略 REMOVE |
| 冲突 | 客户端明确分支：非删除 remote wins，远端 tombstone 时 local wins | `default` local wins；`merge` server wins |
| 重试幂等 | client tag + 稳定临时 ID + originator 信息 | continuation + mappings + cache；cache 丢失则失效 |
| 排序 | unique position，相对位置 | 文件夹 REORDER，整段顺序 |
| 并发写保护 | 中心服务端 + version | Git/S3 conditional write；WebDAV 仍弱 |
| 元数据原子性 | 数据和 metadata 同一次写入 | cache/mappings/continuation 分键/分表，按进度 tick 协调 |

### 6.2 “整文件快照”不是唯一根因

如果只把 XBEL/HTML 换成 JSON 或增加一个文件锁，仍然不能解决：

- 删除没有墓碑；
- cache 丢失后无法区分“初次同步”和“状态损坏”；
- URL 改变/外部重写导致身份变化；
- 并发写没有 revision；
- 冲突策略不明确。

Chrome 的初次合并也返回整体状态；它能工作，是因为它有 UUID、metadata、tombstone 和明确的“只首次调用”边界。**floccus 缺的是这套状态模型，不是某一种文件格式。**

### 6.3 floccus 的具体失效链

典型链路一：删除复活

```text
本地删除书签 X
  -> cache 记录 X 曾在 server/local 共同存在
  -> 正常同步时 Scanner 看到 X 在 local 消失 => REMOVE
  -> 删除传播到 server

若 cache 因错误被 init() 清空：
  -> 下一次 chooseStrategy 看到空 cache => Merge
  -> server 仍有 X，local 没有 X
  -> Merge 把 X 当作“server-only，需要在 local 创建”
  -> 删除被复活
```

典型链路二：重复

```text
Commit 响应丢失 / 本地 mappings 丢失
  -> 下一次同步无法把已提交实体与本地实体配对
  -> Merge 以 URL/标题重新匹配，或直接 CREATE
  -> 同一实体出现两份
```

典型链路三：WebDAV 覆盖

```text
客户端 A 读取文件
客户端 B 读取同一文件
A PUT 整个快照
B 在不知道 A 已写的情况下 PUT 整个快照
  -> B 覆盖 A 的变更（锁过期/未及时看到锁时）
```

### 6.4 Chrome 也不是万能的

Chrome 的初次合并同样有“metadata 清空 + tombstone 不参与 merge → 复活”的官方警告。区别是：

- Chrome 只在数据类型第一次启用时调用 `MergeFullSyncData`，不会把任意 cache 丢失都当成初次合并；
- Chrome 有 UUID 和 metadata，语义匹配只是 fallback；
- Chrome 有显式 tombstone 和 progress marker，正常增量同步不依赖“当前列表缺了谁”。

所以正确的结论不是“Chrome 的方案完美”，而是：**floccus 至少要把“初次合并”与“故障恢复”分开，并把删除/身份/版本做成显式状态。**

---

## 7. 架构建议

### P0：先阻止“非破坏性恢复”变成“重置”

#### P0-1 把 cache 状态显式化

不要只根据 `cacheTree.children.length === 0` 判断初次同步。增加持久状态，例如：

```ts
type CacheState =
  | { kind: 'never-synced' }
  | { kind: 'valid', revision: string, tree: Folder }
  | { kind: 'lost', lastKnownRevision?: string }
```

规则：

- `never-synced`：允许 initial merge；
- `valid`：正常三方同步；
- `lost`：不要自动进入 Merge；进入只读/冲突状态，要求用户确认 reset，或使用 tombstone/history 恢复；
- 显式 reset：单独的 `reset` 操作，明确告知会丢失待同步删除。

最低成本版本：增加一个 `hasCompletedInitialSync` 标志和 `lastSuccessfulRevision`；不要只依赖空树。

#### P0-2 错误恢复不得调用 `init()`

`init()` 应该是“第一次初始化”，不是“清空后重来”。建议：

- 将 `init()` 与 `reset()` 分离；
- 所有可重试错误（取消、网络、锁、条件写冲突、解析失败、远端变更）只保留状态并结束本次同步；
- 只有用户显式 reset，或本地根文件夹确实不存在且用户确认重新选择时，才清空 cache/mappings；
- 修正 E026 的生产路径：如果取消同步不应丢失状态，则把 E026 加入保留白名单；如果确实要清空，需要独立理由和测试，而不是依赖 `isTest` 特判。

#### P0-3 为 reset 增加保护

- reset 前备份 cache/mappings/continuation（至少保留最近一次）；
- UI 明确提示“会丢失尚未同步的删除”；
- 测试覆盖：删除后 reset、删除后 cache 丢失、删除后取消同步，分别应有什么行为。

### P1：稳定身份 + revision + tombstone

#### P1-1 引入不可变 UUID / client tag

建议在 `Bookmark` / `Folder` 上增加：

- `uuid`：跨客户端不可变；
- `clientTag`：由 UUID 派生，发布后不可改变；
- `serverId`：适配器自己的 ID，允许变化；
- `parentUuid`：比 parent server ID 更稳定。

实现原则：

- UUID 匹配优先；
- URL/标题/父标题只作为 **initial merge** 的 fallback；
- fallback 匹配成功后，立即写入 UUID，后续不再依赖内容派生；
- 不要把数值 `id` 直接换成 UUID 而破坏适配器语义；可以新增独立属性，保留 adapter-specific ID。

迁移：

1. 读取现有 XBEL/HTML 的 `id`；
2. 为每个条目生成 UUID；
3. 写回文件（XBEL 可用自定义属性，HTML 可用 `ID` 或 sidecar）；
4. 老文件无 ID 时，先生成 UUID，但要接受“外部程序下次重写可能丢失”的限制；
5. 迁移必须一次性、可重试、不可重复生成不同 UUID。

#### P1-2 文件后端增加 snapshot revision 与 CAS

定义统一接口：

```ts
interface ISnapshotBackend {
  readSnapshot(): Promise<{ tree: Folder, revision: string }>
  writeSnapshot(tree: Folder, expectedRevision: string): Promise<{ revision: string }>
}
```

映射：

- Git：revision = commit OID；已有 parent + non-force push；
- S3：revision = ETag；已有 `If-Match` / `If-None-Match`；
- WebDAV：增加 ETag / `If-Match`，锁只作为租约，不作为正确性来源；
- 其他文件后端：使用服务端提供的版本号/ETag；没有就退化为“锁 + 明确失败”，不要静默覆盖。

重要规则：**revision 不匹配时，不得根据旧 cache 推断删除。** 应重新读取快照，做三方合并或安全失败；不能把旧 cache 的 REMOVE 直接写到新 revision 上。

#### P1-3 tombstone / change journal

不要只把 tombstone 内嵌进 XBEL/HTML。外部程序会重写文件，未知元素/属性可能被丢弃。建议：

**Git**

- 用 Git 历史作为 journal；
- 比较 `lastRevision..currentRevision` 的 diff，结合文件中的 UUID，找出真正删除的实体；
- 需要区分“用户删除”与“外部工具整体重写”：如果整个文件被非 floccus 提交重写，不能把缺失项一律当删除；应标记为外部快照变更，走保守合并/人工确认。

**WebDAV / S3**

- 增加 sidecar，例如 `<bookmark-file>.floccus.json`：

```json
{
  "schema": 1,
  "revision": "etag-or-version",
  "tombstones": [
    {"uuid": "...", "deletedAt": "2026-12-05T...", "parentUuid": "..."}
  ],
  "entities": {
    "uuid": {"serverId": "...", "version": 12}
  }
}
```

- sidecar 和数据文件都要 conditional write；
- 两个对象无法原子更新时，使用 manifest 作为主状态，数据文件作为导出；或者允许 sidecar 领先并在下一次同步修复；
- 失败时不要删除 tombstone；先重试。

**记录规则**

- 只对“真正执行成功的 server REMOVE”记 tombstone；
- 不把本地过滤（`filterUnacceptedBookmarks`）、failsafe 阻止的删除、unidirectional overwrite 当成 server 删除；
- 文件夹 tombstone 覆盖整个子树；
- GC 保留期必须大于最大离线时间；没有可靠上限时，不要自动 GC，或保留一个可配置的保守窗口。

#### P1-4 明确冲突策略

建议先把策略写成产品决定，再写代码：

- 非删除、两边都改：选择 remote wins（共享状态优先）或 local wins（本机编辑优先），不能在不同策略里随机变化；
- 远端 tombstone + 本地 pending：local wins（避免误删本地未提交内容）；
- 本地删除 + 远端真实更新：remote wins（避免丢失远端新内容）；
- 无法判断父节点：local wins / 保留孤儿候选，不要静默删除；
- 所有冲突写入 conflict journal，必要时保留 losing version。

Chrome 的分支可以作为参考，但不要把它当作“唯一正确策略”；尤其是 floccus 面向多个异构后端，冲突策略需要可配置、可审计。

### P2：排序与长期演进

#### P2-1 用稳定排序键替代整文件夹重写

可以为每个条目增加 `position` / `uniquePosition`：

- 相对位置，不是目标 index；
- 移动只改被移动条目的位置；
- 文件格式支持时写入属性，不支持时放 sidecar；
- 保留现有的“父先子后、删除最后”执行顺序。

这能减少整文件/整文件夹的写放大，也能降低并发 reorder 冲突。

#### P2-2 元数据与数据同事务

- 浏览器：cache、mappings、UUID/tombstone 元数据尽量放在同一 IndexedDB 事务；
- native：SQLite 同一事务写 tree/cache/continuation/metadata；
- 文件后端：sidecar + 数据文件用 revision 绑定；无法原子时，明确记录“可能领先/落后”的恢复流程。

#### P2-3 可观测性

增加以下指标/日志：

- 每次同步的 `cacheState`、`lastRevision`、`currentRevision`；
- `create/update/move/remove/tombstone` 数量；
- 冲突数量、胜者、是否保留 losing version；
- Merge 被触发的真实原因（first sync / explicit reset / cache lost）；
- 重复条目率、删除复活率、WebDAV 条件写失败率。

### 不建议直接照搬 Chrome 的部分

- Chrome 的 tombstone 保留期、GC 和服务端并发排序没有公开；不能假设文件后端可以无限保留。
- Chrome 的中心服务端负责分配 server ID/version、执行 client tag 唯一性约束；文件后端没有这些能力，需要 Git 历史、sidecar 或显式 CAS 模拟。
- Chrome 的本地模型和 metadata 是同一存储事务；floccus 的浏览器 cache/mappings/continuation 目前是分开的键，直接照搬“原子 metadata”需要改存储层。
- Chrome 的 `MergeFullSyncData` 明确依赖“只在第一次启用时调用”；floccus 不能把任意空 cache 都映射到这个语义。

### 可以借鉴的部分

- 不可变 UUID / client tag；
- base version + 条件写；
- 显式 tombstone；
- opaque progress/revision；
- 父先子后、删除最后；
- 相对排序（unique position）；
- 幂等重试和 originator 重新关联。

---

## 8. 建议的验收测试

1. **删除复活**：本地删除 → cache 被意外清空 → 下一次同步不得自动复活；应要求显式 reset 或使用 tombstone 恢复。
2. **取消同步**：生产标志下 E026 取消 → cache/mappings/continuation 保留，下一次不重复、不复活。
3. **真正初次同步**：无任何历史 → 允许 initial merge；服务端-only 条目进入本地，本地-only 条目上传。
4. **空账号**：确实没有任何书签的账号不能被无限识别为“初次同步”；应走正常增量路径。
5. **URL 改变**：有 UUID 时是 UPDATE，不是 REMOVE + CREATE。
6. **文件夹改名/移动**：UUID 不变，子项不因父 ID 改变而全部重建。
7. **相同 URL 不同 UUID**：两条书签都保留，不被 URL 去重。
8. **Git 并发 push**：非 fast-forward 被拒绝，不 force，下一次基于新 tip 重试。
9. **WebDAV 并发写**：旧 ETag 的 PUT 被 `If-Match` 拒绝，不覆盖对方。
10. **父 tombstone**：子树删除正确；子项有 pending 修改时的行为必须有明确测试和产品决定。
11. **tombstone GC**：超过保留期后不会把历史删除重新当成新实体。
12. **外部重写文件**：非 floccus 工具重写 XBEL/HTML 时，不把“缺失项”全部误判为删除；至少给出保守失败/人工确认。

---

## 9. 结论

Chrome / Edge 的可借鉴核心不是“用 JSON 而不是 XBEL”，而是：

> **用稳定身份描述实体，用显式 tombstone 描述删除，用 server version / progress marker 描述因果进度，用条件写和幂等重试保证并发安全。**

floccus 当前已经有不错的工程基础：cache、mappings、continuation、分阶段 plan、文件后端 `onSyncCommit`、Git/S3 条件写、瞬时错误保留状态。问题集中在四个边界：

1. **空 cache 的语义过宽**：把初次同步、reset、cache 丢失、空账号混在一起；
2. **删除不可见**：只靠当前树缺失推断删除；
3. **身份不稳定**：文件无 UUID，URL/标题派生 ID 会在内容变化或外部重写时漂移；
4. **缺少 revision 抽象**：Git/S3 已有条件写，WebDAV 仍可能整文件覆盖。

建议顺序是：**P0 先修错误恢复和 initial merge 边界 → P1 加 UUID/revision/tombstone → P2 再做冲突策略、排序和可观测性。** 这样每一步都能独立降低“删除复活/重复/覆盖”的风险，而不需要一次性重写整个同步引擎。

---

## 10. 实施状态（2026-12-05）

### 已完成

- **P0：同步状态不再被错误清空**
  - `IAccountData.cacheState` 区分 `valid`、`reset`、`lost` 和未同步；新增 `CacheLostError`（E059）与 `MappingsLostError`（E062）。
  - 曾同步过但 cache 丢失时拒绝自动 Merge；cache 在而 mappings 丢失时拒绝 Default 同步。只有 `Account.reset()` 会显式清空。
  - 失败路径不再调用 `init()`；`BrowserAccount.init()` 和 `NativeAccount.isInitialized()` 不再覆盖已有的 mappings/cache。
  - 服务器文件丢失触发的 reset 会同时清空 `lastServerRevision` 和 `syncedItemIdentities`，避免旧 revision 指向已经不存在的历史。
- **P1：删除记忆**
  - `Account` 持久化 `lastServerRevision` 与 `syncedItemIdentities`；本地根目录、书签文件或文件类型变化时自动失效。
  - Git 从 first-parent 历史推导删除；S3/WebDAV 在书签文件旁写 `<bookmark-file>.floccus.json` sidecar；Fake file-snapshot 后端保留历史，供双客户端测试使用。
  - sidecar 带 schema 和单调 `seq`，支持加密 passphrase；S3 用 ETag 条件写，WebDAV 对数据文件 MOVE 和 sidecar PUT 都使用 ETag 条件，冲突时保守跳过本次删除记录。
  - 首次上传也会创建空 sidecar 并返回 revision `0`，保证后续 cache 丢失的客户端有基线可查；文件被删除后重建而旧 sidecar 仍在时，从旧 `seq + 1` 开始新日志，避免重放旧删除。
  - 只有 Merge 应用历史删除；Default 仍依赖 cache 差异。tombstone 只有在内容身份与上次同步记录匹配时才删除，避免“远端已删、本地又编辑过”被误删。
- **冲突策略（刻意保留的差异）**
  - Default（有 cache）：本地编辑优先，`masterLocation = LOCAL`。
  - Merge（无 cache）：服务器版本优先。
  - 这不是遗漏。两者掌握的共同祖先信息不同，强行统一会在一方制造新的覆盖或重复。

### 未完成

- **稳定 UUID / clientTag 尚未落地**：身份仍来自 adapter ID、mappings 和内容派生；外部工具重写 XBEL/HTML 仍可能让 ID 漂移。
- **Google Drive / Dropbox 尚未接入 sidecar**：这两个整文件后端目前没有历史删除推导，cache 丢失后的删除仍可能被本地副本复活。
- **sidecar GC、conflict journal、跨客户端稳定排序**尚未实现；sidecar 会随删除记录增长，需要后续按时间或 revision 截断。
- **已有重复项不会自动清理**：本次改动阻止的是“cache 丢失后再次自动 Merge 造成的新重复”。按 URL 自动去重会误删合法的同 URL、不同书签，因此已有重复需要手动删除，或显式 reset 后重新同步观察。

### 验证

- `npm run typecheck` 通过。
- `npm run lint -- --no-fix`：0 errors（仅既有 warnings）。
- 全量 Node fake 测试：487 passing、45 pending、0 failing。

---

## 11. 来源

### 11.1 floccus 当前代码

- `src/lib/Account.ts`：`Account#sync()`、`Account#chooseStrategy()`、`Account#reset()`、错误处理与 continuation 持久化。
- `src/lib/browser/BrowserAccount.ts` 的 `BrowserAccount#init()`；`src/lib/native/NativeAccount.ts` 的 `NativeAccount#init()`。
- `src/lib/strategies/Default.ts`：`Default#getDiffs()`、`Default#reconcileDiffs()`、`masterLocation`、`Default#planStage3()`、`Default#executeReorderingStage()`。
- `src/lib/strategies/Merge.ts`：`Merge#reconcileDiffs()`。
- `src/lib/Scanner.ts`：`Scanner#diffFolder()`。
- `src/lib/interfaces/CacheStore.ts`（改造前 cache 只有 tree，没有 tombstone/revision 字段）。
- `src/lib/serializers/Xbel.ts`、`src/lib/serializers/Html.ts`、`src/lib/serializers/DerivedIds.ts`。
- `src/lib/Tree.ts` 的 `canMergeWith()`。
- `src/lib/adapters/Git.ts`、`src/lib/adapters/S3.ts`、`src/lib/adapters/WebDav.ts` 的条件写与 `onSyncCommit()`。
- `src/test/p0_transient_state.test.js`（瞬时错误保留、reset 会恢复 server-only 条目）。
- `src/lib/Tombstones.ts`、`src/lib/TombstoneLog.ts`、`src/test/tombstones.test.js`、`src/test/tombstone_sidecar.test.js`（本次新增的删除记忆）。
- 历史设计草案：`git show 2a886ed0:doc/SyncRefactor.md`（仅作背景；其中部分结论已被当前 HEAD 的代码改进）。

### 11.2 Chromium 源码

以下链接均指向 commit `386667e1267888cedc25265d5e07dbb5d7dde3f4`：

- `components/sync/engine/syncer.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/engine/syncer.cc>
- `components/sync/engine/commit.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/engine/commit.cc>
- `components/sync/engine/commit_contribution_impl.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/engine/commit_contribution_impl.cc>
- `components/sync/protocol/sync_entity.proto`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/protocol/sync_entity.proto>
- `components/sync/protocol/bookmark_specifics.proto`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/protocol/bookmark_specifics.proto>
- `components/sync/protocol/entity_metadata.proto`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/protocol/entity_metadata.proto>
- `components/sync/protocol/data_type_state.proto`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/protocol/data_type_state.proto>
- `components/sync/protocol/data_type_progress_marker.proto`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/protocol/data_type_progress_marker.proto>
- `components/sync_bookmarks/bookmark_remote_updates_handler.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync_bookmarks/bookmark_remote_updates_handler.cc>
- `components/sync_bookmarks/bookmark_model_merger.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync_bookmarks/bookmark_model_merger.cc>
- `components/sync_bookmarks/synced_bookmark_tracker.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync_bookmarks/synced_bookmark_tracker.cc>
- `components/sync_bookmarks/bookmark_local_changes_builder.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync_bookmarks/bookmark_local_changes_builder.cc>
- `components/sync/engine/data_type_worker.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/engine/data_type_worker.cc>
- `components/sync_bookmarks/bookmark_data_type_processor.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync_bookmarks/bookmark_data_type_processor.cc>
- `components/sync/base/client_tag_hash.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/sync/base/client_tag_hash.cc>
- `components/bookmarks/browser/bookmark_uuids.cc`：<https://chromium.googlesource.com/chromium/src/+/386667e1267888cedc25265d5e07dbb5d7dde3f4/components/bookmarks/browser/bookmark_uuids.cc>
- 回归测试：`components/sync_bookmarks/bookmark_remote_updates_handler_unittest.cc` L1150-L1218；`bookmark_model_merger_unittest.cc` L1878-L1928。

### 11.3 Chromium 官方设计文档

- Sync overview：<https://www.chromium.org/developers/design-documents/sync/>
- Model API（含 `MergeFullSyncData`、metadata、tombstone 警告）：<https://www.chromium.org/developers/design-documents/sync/model-api/>
- Sync Data Best Practices（client tag immutability、冲突不可 merge、避免 ping-pong）：<https://www.chromium.org/developers/design-documents/sync/sync-data-best-practices/>
- Unique Position API：<https://www.chromium.org/developers/design-documents/sync/unique-positions/>

### 11.4 Microsoft Edge 官方文档

- Configure Microsoft Edge enterprise sync：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-enterprise-sync>
- Edge enterprise sync FAQ（TLS 1.2+、AES128、AIP、ESR、GCC/21Vianet）：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-enterprise-sync-faq>
- Diagnose and fix Edge sync issues（`edge://sync-internals`、`components/sync/driver/data_type_manager_impl.cc`、`https://edge.microsoft.com`）：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-troubleshoot-enterprise-sync>
- Edge and Enterprise State Roaming：<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-enterprise-state-roaming>
- 用户侧 Favorites / reading list 同步说明：<https://support.microsoft.com/en-us/help/4026735>
