'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('api', {
  // 配置
  getConfig: () => invoke('config:get'),
  setConfig: (patch) => invoke('config:set', patch),
  pickDir: (options) => invoke('dialog:pickDir', options),
  pickFFmpeg: () => invoke('dialog:pickFFmpeg'),
  appInfo: () => invoke('app:info'),
  waitForWindow: () => invoke('app:waitForWindow'),

  // 站点
  categories: () => invoke('site:categories'),
  tags: (opts) => invoke('site:tags', opts),
  cvList: () => invoke('site:cvList'),
  cvRatings: (action, age) => invoke('site:cvRatings', action, age),
  cvInfo: (slug) => invoke('site:cvInfo', slug),
  browse: (params) => invoke('site:browse', params),
  verifySite: (url) => invoke('site:verify', url),
  diagnoseSite: () => invoke('site:diagnose'),
  siteStatus: () => invoke('site:status'),
  resetSite: () => invoke('site:reset'),
  onSiteState: (cb) => {
    const h = (_e, state) => cb(state);
    ipcRenderer.on('site:state', h);
    return () => ipcRenderer.removeListener('site:state', h);
  },
  enrichCardActors: (cards) => invoke('site:enrichCardActors', cards),
  post: (url, opts) => invoke('site:post', url, opts),
  image: (url, referer) => invoke('net:image', url, referer),

  // 任务
  createTask: (info, opts) => invoke('task:create', info, opts),
  listTasks: () => invoke('task:list'),
  listLocalAudio: () => invoke('library:list'),
  openLocalAudio: (root, relativePath, action) => invoke('library:open', root, relativePath, action),
  localCover: (root, relativePath) => invoke('library:cover', root, relativePath),
  localActors: (root, relativePath) => invoke('library:actors', root, relativePath),
  downloadHistory: () => invoke('history:list'),
  revealHistory: (id) => invoke('history:reveal', id),
  onHistoryChanged: (cb) => {
    const h = () => cb();
    ipcRenderer.on('history:changed', h);
    return () => ipcRenderer.removeListener('history:changed', h);
  },
  onHistoryError: (cb) => {
    const h = (_e, message) => cb(message);
    ipcRenderer.on('history:error', h);
    return () => ipcRenderer.removeListener('history:error', h);
  },
  pauseTask: (id) => invoke('task:pause', id),
  resumeTask: (id) => invoke('task:resume', id),
  cancelTask: (id) => invoke('task:cancel', id),
  retryTask: (id) => invoke('task:retry', id),
  removeTask: (id) => invoke('task:remove', id),

  // 系统
  reveal: (p) => invoke('shell:reveal', p),
  openExternal: (u) => invoke('shell:openExternal', u),
  openDir: (d) => invoke('shell:openDir', d),

  // 事件
  onTaskUpdate: (cb) => {
    const h = (_e, t) => cb(t);
    ipcRenderer.on('task:update', h);
    return () => ipcRenderer.removeListener('task:update', h);
  },
  onTaskDone: (cb) => {
    const h = (_e, t) => cb(t);
    ipcRenderer.on('task:done', h);
    return () => ipcRenderer.removeListener('task:done', h);
  },
  onConfigChanged: (cb) => {
    const h = (_e, c) => cb(c);
    ipcRenderer.on('config:changed', h);
    return () => ipcRenderer.removeListener('config:changed', h);
  },
  onTaskRemoved: (cb) => {
    const h = (_e, id) => cb(id);
    ipcRenderer.on('task:removed', h);
    return () => ipcRenderer.removeListener('task:removed', h);
  }
});
