# Rail Call-Out List (Render-ready)

## Run locally
```bash
npm install
# create .env (see below)
npm start
```

Open:
- http://localhost:3000/dashboard

## .env example
```env
MONGO_URI=mongodb://127.0.0.1:27017/rail-callout
ADMIN_USER=admin
ADMIN_PASS=change-me
PORT=3000

# Safety switch for clearing DB (disabled by default)
ALLOW_CLEAR=false
```

## Clear Database
From the dashboard:
- Set `ALLOW_CLEAR=true`
- Type `CLEAR` into the confirmation box
- Click **Clear Database**

## XLSX Import
Set `ALLOW_IMPORT=true` to enable XLSX import on the dashboard.


## Dashboard visibility
- Import section is shown only when `ALLOW_IMPORT=true`
- Clear Database section is shown only when `ALLOW_CLEAR=true`
