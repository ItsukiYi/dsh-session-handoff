// 由打包流程写入：运行中代码的版本号。
// 与 package.json 的 version 不一致时，说明"磁盘已更新但进程仍跑旧代码"，需要重启 DSH。
export const LOADED_VERSION = '0.6.1'
