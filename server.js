const {TimeoutError, AuthorizationError, AuthenticationError, ValidationError, RequiredFieldError, NotFoundError} = require("./utils/errors.js");

const express = require('express');
const path = require("path");
const cors = require('cors');
const bodyParser = require("body-parser");
const {requestParam, timeout, redirectToHttps} = require('./utils/Utils');
const {logginMiddleware} = require('logging-js');


const {sendUploadToGCS, multer} = require('./utils/file-uploat-gcs.js');
const getServlets = require('./utils/mapping-url.js');
const cookieParser = require('cookie-parser');

const PORT = process.env.PORT || 8080;
const NODE_ENV = process.env.NODE_ENV;
const BASE = (NODE_ENV === 'development') ? 'build/dev/' : '';

let lastModified = new Date(Number((process.env.GAE_DEPLOYMENT_ID || 0) * 1 / (2 << 27) * 1000)).toUTCString()

function addStatic(app, map) {
    for (let i in map) {
        if (!map.hasOwnProperty(i)) continue;
        app.use(i, express.static(map[i], {
            setHeaders: (res, path) => {
                if (path.endsWith('.js')) {
                    res.setHeader('Last-Modified', lastModified)
                }
            },
        }));
    }
}

function addMappings(app, arr) {
    const mappingUrls = getServlets(arr);
    mappingUrls.forEach(servlet => {
        app.all(servlet.url, async (req, res) => {
            let processor = new servlet(req, res);
            try {
                await processor.checkLogin();
                await processor.validate();
                let value = await Promise.race([
                    processor.execute(),
                    timeout(servlet.timeout || 55)
                ]);
                if (!res.headersSent) {
                    if (value !== undefined) {
                        processor.sendAsJson(value);
                    } else {
                        throw new Error("The servlet did not return anything and it didn't call sendAsJson");
                    }
                }
            } catch (error) {
                if (error instanceof TimeoutError) {
                    req.log.w(error);
                    res.status(408);
                } else if (error instanceof AuthenticationError) {
                    req.log.i(error);
                    if (req.xhr || req.headers.accept.includes('json')) {
                        res.status(401);
                    } else {
                        res.redirect('/login?continue='+encodeURI(req.originalUrl));
                        return;
                    }
                } else if (error instanceof AuthorizationError) {
                    req.log.w(error);
                    if (req.xhr || req.headers.accept.includes('json')) {
                        res.status(403);
                    } else {
                        res.redirect('/logout/unauthorized');
                        return;
                    }
                } else if (error instanceof ValidationError) {
                    req.log.w(error);
                    res.status(400);
                } else if (error instanceof NotFoundError) {
                    req.log.w(error);
                    res.status(404);
                } else if (error instanceof RequiredFieldError) {
                    req.log.w(error);
                    res.status(422);
                } else {
                    req.log.s(error);

                    res.status(500);
                }
                if (process.env.NODE_ENV !== "development") {
                    req.log.d(JSON.parse(JSON.stringify(req.param)));
                }
                processor.sendAsJson(JSON.stringify(error));
            } finally {
                await processor.saveUserHistory();
            }
        });
    });
}

function startAppAndServer(){
    const app = express();
    app.set('trust proxy', true);
    // Express 5 defaults to 'simple', which does not parse a[]=1 or a[b]=1
    app.set('query parser', 'extended');
    app.use('/robots.txt', function (req, res) {
        res.type('text/plain');
        res.send("User-agent: *\nDisallow: /");
    });
    app.use(redirectToHttps);
    app.use(cookieParser());
    if (process.env.NODE_ENV === "development") {
        app.options('/{*splat}', cors({
            origin: true,
            credentials: true,
        }));
    }
    app.use(logginMiddleware());
    app.use(bodyParser.json({limit: "50mb"}));
    app.use(bodyParser.urlencoded({extended: false, limit: "50mb", parameterLimit:50000}));

    // in Express 5 req.query is a getter that parses the url at every read, so changes to it
    // (unflat, req.param.x = y) would be lost. Make it a normal property
    app.use((req, res, next) => {
        Object.defineProperty(req, 'query', {
            value: req.query,
            writable: true,
            configurable: true,
            enumerable: true
        });
        next();
    });

    app.use(multer.any());
    // body-parser 2 leaves req.body undefined when the request has no body
    app.use((req, res, next) => {
        req.body ??= {};
        next();
    });
    app.use(sendUploadToGCS(`${process.env.GOOGLE_CLOUD_PROJECT}.appspot.com`));

    let server = app.listen(PORT, (err) => {
        // Express 5 sends the listen errors (ex: port in use) to this callback
        if (err) throw err;
        console.log(`Server listening on port ${PORT}...`);
    });
    addMappings(app, [
        path.join(__dirname, "./auth"),
        path.join(__dirname, "./get"),
        path.join(__dirname, "./save")
    ]);
    return {app, server};
}

function startApp() {
    let {app} = startAppAndServer()
    return app;
}

module.exports = {
    addMappings,
    BASE,
    addStatic,
    startApp,
    startAppAndServer
};
