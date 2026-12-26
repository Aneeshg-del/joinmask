import { mountJoinMaskApp } from './ui/app';

const app = document.querySelector<HTMLElement>('#app');
if (!app) {
  throw new Error('Missing #app root element.');
}

mountJoinMaskApp(app);
