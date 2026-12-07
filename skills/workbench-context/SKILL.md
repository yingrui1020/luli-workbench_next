---
name: workbench-context
description: 需要查询工作台里的业务知识、公司任职或活动分工时使用。通过 MCP 读取本体指南、业务规则及原文依据，按日期或活动届次核对人员职责。
---

# 工作台知识查询

先确定要回答什么问题、涉及哪项业务或哪届活动、查哪一天。业务规则从 `luli_workbench` 取，成员、岗位和项目分工从 `luli_data` 取。只问人员或分工时，可以直接查名册。以下均为读取操作，参数以当前连接的工具说明为准。

## 查业务规则

1. 用 `get_ontology_context` 发现本体，选定后传 `ontologyId` 读取建设状态、指南和综述的首页，以及关联名册 `directoryBooks`。状态为 `empty` 时，向用户说明该本体尚未建立业务知识。如果选定本体的请求超时，可以用 `read_ontology` 分开读 `guide`、`summary` 和需要的 `structure`。
2. 篇幅合适时读完指南和综述。有下一页就把 `nextOffset` 传给对应分区的 `offset`，一直读到 `nextOffset=null`。长文按目录定位业务分项。指南和综述的 `query` 不筛正文。段内引用给出代表性依据。
3. 在 `read_ontology(section="topics")` 查看正式分项。传 `topicSection` 可列出该分项的事项，也可以用 `query` 输入业务词或日常问法，找到可能相关的事项。把返回的 `section`、`topic` 原样传入 `read_ontology(section="claims", topicSection=分项, topic=事项)`，翻完相关页。只传分项可读该分项全部明细。`catalog.indexedClaims` 按当前可用的知识编号去重，`unindexedClaims` 是当前可用但尚未归入已发布事项的条数。
4. 某词没出现在综述，或事项范围不够时，用业务词查 `claims` 并传 `projectId="all"`。也可在 `entities` 按对象名称、简称或别名找编号，再用 `objectId` 跨项目查知识。查日期、数字、条件或分歧时打开当前知识和证据。
5. 对相关段落里的 `knowledge:` 引用，用 `read_ontology_record` 按编号读取，按返回顺序拼完整条记录。结论采用 `usable=true` 且 `answerPolicy=usable` 的知识，并注明适用对象和时间。遇到待核修订、综述过期或日期未知，说明影响哪项判断。需要核对原话时，用 `read_ontology_source` 找对应快照和原文块。独立查资料可用 `search_usable_materials` 检索，再用 `read_catalog_material` 读命中处。引用群聊时保留该条消息自己的快照和原文块编号。

历史问答版仍可用 `read_ontology(section="claims", question=综述原样问句, projectId="all")` 分页查原有归属。

## 查组织和分工

- **查公司任职**。在本体范围内，优先用 `directoryBooks` 中选用的公司名册。独立查公司时，可用 `read_organization_directory` 列出名册，再传所选的 `bookId` 和业务日期 `activeOn`。现任按北京时间当天查。按人查询先用 `search_people` 找到对应人员，同名时核对账号。再单独传 `personId` 和日期，核对结果所属的名册。
- **查活动分工**。按届次和活动对象选项目名册。用 `read_organization_directory` 找对应板块和职责，已知板块编号时传 `bookId` 和 `id` 读 `item.documentMarkdown`，结合覆盖范围确认对接人。按 `nextOffset` 翻页查找所问条目，需要完整名单时读至末页。
- **回看当时安排**。沿原引用传 `bookId`、`bookVersion`、分工的 `id` 和 `version`。需要当时的板块正文时，在同一名册版本下用 `teamRef` 的编号和版本读取板块。名册缺项时说明缺的是哪段分工，原文回执可以佐证当次实际参与的人。
