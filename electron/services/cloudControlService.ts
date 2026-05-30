/**
 * CloudControlService
 *
 * 该服务原本会采集设备指纹、应用版本、页面访问轨迹等使用数据，
 * 并通过原生层 wcdb_cloud_report 上报到第三方地址 https://api.weflow.top。
 *
 * 出于隐私考虑，此处已将整个遥测/数据上报功能禁用：
 * 所有方法均为空操作（no-op），不会采集任何数据，也不会发起任何网络请求。
 *
 * 仅保留原有的方法签名，以兼容主进程中的调用点。
 */
class CloudControlService {
  async init(): Promise<void> {
    // 遥测已禁用：不初始化、不上报
  }

  recordPage(_pageName: string): void {
    // 遥测已禁用：不记录页面访问
  }

  async stop(): Promise<void> {
    // 遥测已禁用：无需停止任何上报任务
  }

  async getLogs(): Promise<{ success: boolean; logs?: string[]; error?: string }> {
    return { success: true, logs: [] }
  }
}

export const cloudControlService = new CloudControlService()
