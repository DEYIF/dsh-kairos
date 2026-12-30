// A narrow playback guard for explicit management requests. Interrupting a
// spoken explanation and creating a one-shot note remain normal voice turns.
export function studyManagement(text) {
  const t = String(text || '').replace(/\s+/g, '')
  const target = /伴学|陪学|学习陪伴|学习监督|学习提醒|家长模式|监督项|手机提醒|坐姿提醒|停笔提醒/
  const change = /停掉|停止|停用|暂停|停了|停下|停一停|关[闭掉了]|禁用|静音|取消|结束|恢复|重新?开|启用|开启|开始|延长|修改|调整|改[为下成一]|别再|不要再/
  const stop = /(?:别|不用|不要|不再|不许|停止|取消|关闭|关掉|停掉|暂停)(?:再|一直|老是|给我|对我|任何|所有){0,3}(?:监督|管我|盯着我|提醒(?:我)?(?:看手机|玩手机|用手机|坐姿|学习|写作业|了|啦|哦|吧|啊|呀|行吗|好吗|可以吗)*$)/
  return t.split(/[，,。？！?!；;]/).some(clause => {
    const action = clause.replace(/(?:停止|暂停|结束)(?:讲题|讲解|说话|朗读|播放|播报)/g, '')
    if (stop.test(action)) return true
    if (!target.test(action)) return false
    return change.test(action) || /(?:关|停)(?:掉|了|一下|吧|啊|呀)?$|(?:关|停)(?:一下)?(?:伴学|陪学)/.test(action)
  })
}
