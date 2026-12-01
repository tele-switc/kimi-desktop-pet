const { app, screen } = require('electron');
const fs = require('fs');
const path = require('path');

app.whenReady().then(() => {
  const data = {
    primary: screen.getPrimaryDisplay(),
    all: screen.getAllDisplays()
  };
  const out = path.join(__dirname, 'screen-info.json');
  fs.writeFileSync(out, JSON.stringify(data, null, 2));
  console.log('显示器信息已写入:', out);
  app.exit(0);
});
