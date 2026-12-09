/**
 * 联程改签（reroute）复核台入口的兼容门面。
 * 实际实现位于 ./relief.js，通行材料合并模型位于 ../network/passages.js。
 */
export * from "./relief.js";
export {
  PassageBoard,
  PassageBook,
  material,
  materialCells,
  validateMaterials,
  kindCode,
  edgeRef
} from "../network/passages.js";
export {findReliefRoutes,walkCompletion} from "../network/reroute.js";
