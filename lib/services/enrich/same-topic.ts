/**
 * 同主题判定 —— 保持旧 import 路径的兼容门面（2026-12-20）。
 *
 * 实现已下沉到 `select/filters/same-topic.ts`（层 1 口径层）：商机库存（select 层）
 * 与 exec 池/聚类必须共用同一套同事件判定，低层不能反向依赖 enrich（层 2）。
 * 本文件只做 re-export，既有 `from "./same-topic"` / `from "../enrich/same-topic"` 零改动。
 */
export * from "../select/filters/same-topic";
