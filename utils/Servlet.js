const {AuthenticationError, AuthorizationError, RequiredFieldError, ValidationError} = require("./errors");
const {getCircularReplacer} = require('./Utils');
const {getApps, initializeApp} = require('firebase-admin/app');
const {getAuth} = require('firebase-admin/auth');
const {getFirestore, Timestamp} = require('firebase-admin/firestore');
const {BigQuery} = require('@google-cloud/bigquery');
const {unflat} = require("./unflat");
const sanitizeHtml = require("sanitize-html");


/**
 * A database document
 * @typedef {Object} DatabaseDocument
 * @property {String} _id the id of the document
 * @property {String} _path the path of the document in the database. it can have 2 formats: company/company_id/collection/_id or collection/_id
 */

/**
 * A company entity
 * @typedef {DatabaseDocument} Company
 * @property {String} companyName
 * @property {String} companyId
 * @property {String} companyType
 */

/**
 * A database document or null
 * @typedef {null|DatabaseDocument} NullableDatabaseDocument
 */
/**
 * Logger
 * @typedef {Object} CBNLogger
 * @property {Function} d
 * @property {Function} i
 * @property {Function} w
 * @property {Function} s
 * @property {Function} tag
 */

/**
 * This is the base class for all the API calls <br />
 * You need to override it and override <br/>
 * {@link Servlet#execute} <br/>
 * {@link Servlet.url} <br/>
 * @abstract
 */
class Servlet {

    /**
     * @abstract
     * @type {string|Array}
     */
    static url = null;

    /**
     *
     * @type {Array}
     */
    requiredUserType = [];

    /**
     *
     * @type {boolean}
     */
    requiredLogin = true;
    /**
     * Extend it and return an array of params that are mandatory to be able to process the request
     * @type {Array<String>}
     */
    requiredParams = [];

    /**
     * We store the actions the user did to save them in the DB
     * @type {[]}
     */
    _userHistory =[]

    /**
     * Should the request be filtered for HTML tags and encode them?
     * @type {boolean}
     */
    get xssFilter() {
        return true;
    }

    /**
     *
     * @param {Express.Request & {log:CBNLogger}} req
     * @param {Express.Response} res
     */
    constructor(req, res) {
        /** @type {Express.Response} */
        this.res = res;
        /** @type {Express.Request & {param:ParsedQs,paramNoXSSCheck: ParsedQs,log:CBNLogger }} */
        this.req = req;
        this.checkXSS();
        this._companyId = this.req.param._companyId;

        /** @type {CBNLogger} */
        this.logger = this.req.log;
        this._initializeAppAndDatabase();
        this.logger.tag("companyId", this._companyId);
    }

    /**
     *
     * @type {import('firebase-admin/firestore').Firestore}
     */
    get db() {
        return Servlet._db;
    }

    /**
     *
     * @type {BigQuery}
     */
    get bigQueryDb() {
        return Servlet._bigquery;
    }

    /**
     * @private
     */
    _initializeAppAndDatabase() {
        if (getApps().length === 0) {
            initializeApp({
                projectId: process.env.GOOGLE_CLOUD_PROJECT
            });
            // getFirestore().settings({
            //     ignoreUndefinedProperties: true,
            // })
            Servlet._db = getFirestore();
            Servlet._bigquery = new BigQuery({});
        } else if (Servlet._db === undefined) {
            Servlet._db = getFirestore(getApps()[0]);
            Servlet._bigquery = new BigQuery({});
        }
    }

    /**
     * @returns {Promise<null|import('firebase-admin/auth').DecodedIdToken>}
     */
    async getUser() {
        if (this._user === undefined) {
            const sessionCookie = this.req.cookies?.session ?? '';
            if (sessionCookie !== "") {
                try {
                    this._user = await getAuth().verifySessionCookie(sessionCookie);
                } catch (e) {
                    this.res.clearCookie('session', {
                        httpOnly: true,
                        secure: this.req.protocol === "https",
                        sameSite: "lax"
                    });
                    throw new AuthenticationError(e.message);
                }
            } else if (this.req.headers["x-appengine-taskname"] !== undefined) {
                this._user = {
                    email: "task@" + (process.env.GOOGLE_CLOUD_PROJECT ?? "local") + ".iam.gserviceaccount.com",
                    uid: "task"
                }
            } else if (this.req.headers["x-appengine-cron"] !== undefined) {
                this._user = {
                    email: "cron@" + (process.env.GOOGLE_CLOUD_PROJECT ?? "local") + ".iam.gserviceaccount.com",
                    uid: "cron"
                }
            } else {
                this._user = null;
            }
        }
        this.logger.tag("user", this._user ? this._user.email : null);
        return this._user;
    }

    /**
     * @returns {Promise<Company[]>}
     */
    async getAllUserCompanies() {
        let user = await this.getUser();
        if (user == null) {
            return [];
        } else if (this._isAdmin(user)) {
            return await this._getAllUserCompaniesAdmin();
        } else {
            let accounts = await this.runQuery("", 'account', [
                ['accountEmail', '==', user.email]
            ]);
            let ids = new Set();
            for (let i = 0; i < accounts.length; i++) {
                if (accounts[i].accountType === "SuperAdmin") {
                    return await this._getAllUserCompaniesAdmin();
                }
                ids.add(accounts[i]._companyId);
            }
            ids = [...ids];
            if (ids.length === 0) {
                return [];
            }
            return this.getDocuments("", "company", [...ids])
        }
    }

    /**
     *
     * @returns {Promise<Company[]>}
     * @private
     */
    async _getAllUserCompaniesAdmin() {
        return [
            ...await this.runQuery('', 'company', [['_deleted', '==', null]]),
            {
                _id: 'default',
                companyName: 'Default'
            }
        ];
    }

    /**
     *
     * @param user
     * @param _companyId
     * @returns {Object}
     * @private
     */
    _getSuperAdminCont(user, _companyId) {
        return Object.assign(user, {accountType: 'SuperAdmin', _companyId, accountEmail: user['email']});
    }

    /**
     *
     * @param _companyId
     * @returns {Promise<null|Object>}
     */
    async getAccount(_companyId) {
        if (this._account === undefined) {
            _companyId = _companyId ? _companyId : this.req.param['_companyId'];
            let user = await this.getUser();
            if (user == null) {
                this._account = null;
            } else if (this._isAdmin(user)) {
                this._account = this._getSuperAdminCont({...user}, _companyId);
            } else {
                let accounts = await this.runQuery('', 'account', [['accountEmail', '==', user.email]]);
                if (_companyId) {
                    for (let i = 0; i < accounts.length; i++) {
                        if (accounts[i].accountType === "SuperAdmin") {
                            this._account = {...user, ...accounts[i], _companyId};
                            return this._account;
                        } else if (accounts[i]._companyId === _companyId) {
                            this._account = accounts[i];
                            return this._account;
                        }
                    }
                } else {
                    this._account = accounts.length > 0 ? accounts[0] : null;
                }
            }
        }
        return this._account;
    }

    /**
     *
     * @param user
     * @returns {Boolean}
     * @private
     */
    _isAdmin(user) {
        return [
            "task@" + (process.env.GOOGLE_CLOUD_PROJECT ?? "local") + ".iam.gserviceaccount.com",
            "cron@" + (process.env.GOOGLE_CLOUD_PROJECT ?? "local") + ".iam.gserviceaccount.com"
        ].includes(user.email);
    }

    /**
     *
     * @returns {Promise<boolean>}
     */
    async validate() {
        if (this.requiredParams.length === 0) {
            return true;
        }
        let missingParams = this.requiredParams.filter(param =>
            this.req.param[param] == null ||
            this.req.param[param] === "" ||
            (param === "_companyId" && this.req.param[param] === "default"));
        if (missingParams.length === 0) {
            return true;
        }
        throw new RequiredFieldError("Invalid params: " + missingParams.join(", "));
    }


    sanitizeXSS_String(dirty) {
        return sanitizeHtml(dirty, {
            allowedTags: [],
            allowedAttributes: {},
            disallowedTagsMode: "escape",
            parser: {
                lowerCaseTags: false,
                lowerCaseAttributeNames: false
            }
        }).replace(/&amp;/g, "&");
    }

    sanitizeXSS_Alert(dirty, clean) {
        if (process.env.XSS === "error") {
            throw new ValidationError("XSS validation")
        }
        if (process.env.XSS === "logout") {
            throw new AuthorizationError("XSS validation")
        }
    }

    sanitizeXSS_Array(obj) {
        return obj.map((val) => this.sanitizeXSS(val))
    }

    sanitizeXSS_Object(obj) {
        return Object.fromEntries(Object.entries(obj).map(([key, val]) => [key, this.sanitizeXSS(val)]))
    }

    sanitizeXSS(dirty) {
        if (dirty === null || dirty === undefined) {
            return dirty;
        }
        if (typeof dirty === 'string') {
            let clean = this.sanitizeXSS_String(dirty);
            if (clean !== dirty) {
                this.sanitizeXSS_Alert(dirty, clean)
            }
            return clean;
        }
        if (Array.isArray(dirty)) {
            return this.sanitizeXSS_Array(dirty);
        }
        if (typeof dirty === 'object') {
            return this.sanitizeXSS_Object(dirty);
        }

        return dirty;
    }

    checkXSS(){
        unflat(this.req.body);
        unflat(this.req.query);
        unflat(this.req.params);

        this.req.paramNoXSSCheck = new Proxy(this.req, {
            get(target, name) {
                if (target.body[name] !== undefined) {
                    return target.body[name]
                }
                if (target.query[name] !== undefined) {
                    return target.query[name]
                }
                if (target.params[name] !== undefined) {
                    return target.params[name]
                }
                return undefined;
            },
            set(target, name, value) {
                if (target.body[name] !== undefined) {
                    target.body[name] = value;
                } else if (target.query[name] !== undefined) {
                    target.query[name] = value;
                } else if (target.params[name] !== undefined) {
                    target.params[name] = value;
                } else {
                    target.body[name] = value;
                }
                return true;
            },
            has(target, name) {
                return target.body[name] !== undefined || target.query[name] !== undefined || target.params[name] !== undefined;
            },
            getOwnPropertyDescriptor(target, name) {
                return {
                    enumerable: true,
                    configurable: true,
                };
            },
            ownKeys(target) {
                return [
                    ...Object.keys(target.params),
                    ...Object.keys(target.query),
                    ...Object.keys(target.body)
                ]
            },
        });
        if (process.env.XSS === "noFilter") {
            this.req.param = this.req.paramNoXSSCheck;
        } else {
            this.req.param = new Proxy(this, {
                get(target, name) {
                    let dirty = target.req.paramNoXSSCheck[name];
                    return target.xssFilter ? target.sanitizeXSS(dirty) : dirty;
                },
                set(target, name, value) {
                    target.req.paramNoXSSCheck[name] = value;
                    return true;
                },
                has(target, name) {
                    return target.req.paramNoXSSCheck[name]
                },
                getOwnPropertyDescriptor(target, name) {
                    return {
                        enumerable: true,
                        configurable: true,
                    };
                },
                ownKeys(target) {
                    return Object.keys(target.req.paramNoXSSCheck)
                },
            });
        }
    }

    /**
     *
     * @returns {Promise<void>}
     * @throws {AuthenticationError|AuthorizationError}
     */
    async checkLogin() {
        if (this.requiredLogin) {
            let account = await this.getAccount();
            if (account === null) {
                throw new AuthenticationError("No user");
            }
            if (this.requiredUserType.length > 0 && account.accountType !== "SuperAdmin") {
                if (!this.requiredUserType.includes(account.accountType)) {
                    throw new AuthorizationError("Invalid user type");
                }
            }
        }
    }

    /**
     *
     * @param {Array|Object|String} str
     */
    sendAsJson(str) {
        if(this.req.get('origin') && process.env.NODE_ENV === "development"){
            this.res.setHeader('Access-Control-Allow-Origin', this.req.get('origin'))
            this.res.setHeader('Access-Control-Allow-Credentials', "true")
        }
        this.res.setHeader('Content-Type', 'application/json; charset=UTF-8');
        if (typeof str === "string") {
            this.res.send(str);
        } else {
            this.res.send(JSON.stringify(str, getCircularReplacer()));
        }
    }

    /**
     *
     * @param {String|Object}str
     */
    sendError(str) {
        if (typeof str === "string") {
            throw new ValidationError(str);
        } else {
            if (str.message) {
                let error = new ValidationError(str.message);
                for (let [key, val] of Object.entries(str)) {
                    error[key] = val;
                }
                throw error;
            } else {
                throw new ValidationError(JSON.stringify(str, getCircularReplacer()));
            }
        }
    }

    /**
     * Execute the code and return the value to send as response
     * @returns {Promise<String|Object|Array|void>}
     * @abstract
     */
    async execute() {
        throw new Error('Execute method not implemented');
    }

    /**
     *
     * @param snapshot
     * @returns {DatabaseDocument[]}
     */
    processDocuments(snapshot) {
        let toReturn = [];
        snapshot.forEach(doc => {
            let processedData = this._processData(doc.data());
            toReturn.push({_id: doc.id, _path: doc.ref.path, ...processedData});
        });
        return toReturn;
    }

    /**
     *
     * @param data
     * @returns {*}
     * @private
     */
    _processData(data) {
        Object.entries(data).forEach(([key, value]) => {
            if (value instanceof Timestamp) {
                data[key] = value.toDate();
            }
            let keys = key.split('.');
            if (keys.length > 1) {
                data[keys[0]] = data[keys[0]] ? data[keys[0]] : {};
                data[keys[0]][keys[1]] = value;
                delete data[key];
            }
        });
        delete data._path;
        delete data._id;
        delete data._pathCollection;

        return data;
    }

    /**
     *
     * @param _companyId
     * @param collection
     * @param _id
     * @param newData
     * @param merge
     * @returns {Promise<DatabaseDocument>}
     */
    async updateDocument(_companyId, collection, _id, newData, merge=false) {
        _id = !_id && newData.uniqueId ? newData.data[newData.uniqueId] : _id;
        newData = newData.uniqueId ? newData.data : newData;
        newData = this.cleanObject(newData);
        let _path = _companyId !== 'default' && _companyId !== '' ? `company/${_companyId}/${collection}` : collection;
        if (typeof _id === 'string') {
            _id = _id.trim();
        }
        let dataToUpdate = {...newData};
        delete dataToUpdate._path;
        delete dataToUpdate._id;
        delete dataToUpdate._pathCollection;

        let doc = _id ?
            await this.db.collection(_path).doc(_id).set(dataToUpdate, {merge: !!merge}) :
            await this.db.collection(_path).add(dataToUpdate);

        let savedData = _id ? {
            _id: _id,
            _path: `${_path}/${_id}`,
            ...dataToUpdate
        } : {
            _id: doc.id,
            _path: doc.path,
            ...dataToUpdate
        };
        this.saveHistory(_companyId, collection, savedData);
        return savedData;
    }

    /**
     *
     * @param _companyId
     * @param collection
     * @param newData
     * @returns {Promise<google.datastore.v1.ICommitResponse>}
     */
    async saveHistory(_companyId, collection, newData) {
        let account = await this.getAccount() || {};
        let fields = Object.entries(newData).map(([key, value]) => {
            return {name: key, value: typeof value === "string" ? value : JSON.stringify(value)}
        });
        let row = {
            company: _companyId,
            collection: collection,
            id: newData._id,
            date: new Date(),
            account: account._id,
            accountEmail: account.accountEmail,
            field: fields
        };
        return this.bigQueryDb.dataset("history")
            .table("history")
            .insert([row])
            .catch(() => {
            });
    }

    /**
     *
     * @param _path
     * @param newData
     * @param merge
     * @returns {Promise<DatabaseDocument>}
     */
    async updateDocumentByPath(_path, newData, merge) {
        let dataToUpdate = {...newData};
        delete dataToUpdate._path;
        delete dataToUpdate._id;
        delete dataToUpdate._pathCollection;


        let doc = await this.db.doc(_path).set(dataToUpdate, {merge: !!merge});
        let savedData = {
            _id: _path.split("/").at(-1),
            _path: _path,
            ...dataToUpdate
        };
        this.saveHistoryByPath(_path, dataToUpdate);
        return savedData;
    }

    /**
     *
     * @param _path
     * @param newData
     * @returns {Promise<google.datastore.v1.ICommitResponse[]>}
     */
    async saveHistoryByPath(_path, newData) {
        let splits = _path.split('/');
        return splits.length === 2 ?
            this.saveHistory('', splits[0], {...newData, _id: splits[1]}) :
            this.saveHistory(splits[1], splits[2], {...newData, _id: splits[3]});
    }

    /**
     * Removes the undefined properties from object
     * Warning: this mutaes the Object
     * @param newData
     * @returns {*}
     */
    cleanObject(newData) {
        Object.keys(newData).forEach(key => {
            if (newData[key] === undefined) {
                delete newData[key];
            }
            if(newData[key] && typeof newData[key] === "object"){
                this.cleanObject(newData[key])
            }
        });
        return newData;
    }

    /**
     *
     * @param _companyId
     * @param collection
     * @param _id
     * @returns {Promise<DatabaseDocument>}
     */
    async deleteDocument(_companyId, collection, _id) {
        return this.updateDocument(_companyId, collection, _id, {_deleted: new Date()}, true);
    }

    async permanentlyDeleteDocument(_companyId, collection, _id){
        if (_id === null || _id === undefined || _id === "") {
            return null;
        }
        let _pathCollection = _companyId !== 'default' && _companyId !== '' ? `company/${_companyId}/${collection}` : collection;
        let _path = `${_pathCollection}/${_id}`
        return this.permanentlyDeleteDocumentByPath(_path)
    }

    async permanentlyDeleteDocumentByPath(_path){
        let doc = await this.db.doc(_path);
        return doc.delete()
    }

    /**
     *
     * @param _path
     * @returns {Promise<DatabaseDocument>}
     */
    deleteDocumentByPath(_path) {
        return this.updateDocumentByPath(_path, {_deleted: new Date()}, true);
    }

    /**
     *
     * @param _companyId
     * @param collection
     * @param _id
     * @returns {Promise<NullableDatabaseDocument>}
     */
    async getDocument(_companyId, collection, _id) {
        if (_id === null || _id === undefined || _id === "") {
            return null;
        }
        let _pathCollection = _companyId !== 'default' && _companyId !== '' ? `company/${_companyId}/${collection}` : collection;
        return this.getDocumentByPath(`${_pathCollection}/${_id}`)
    }

    /**
     *
     * @param _path
     * @returns {Promise<NullableDatabaseDocument>}
     */
    async getDocumentByPath(_path) {
        let doc = await this.db.doc(_path).get();
        return this._documentSnapshotToEntity(doc);
    }

    /**
     *
     * @param _companyId
     * @param collection
     * @param {String[]} _ids
     * @returns {Promise<DatabaseDocument[]>}
     */
    async getDocuments(_companyId, collection, _ids) {
        _ids = _ids.filter(id => id !== null && id !== undefined && id !== "");
        let _pathCollection = _companyId === '' || _companyId === 'default' ? collection : `company/${_companyId}/${collection}`;
        let _paths = _ids.map(_id => `${_pathCollection}/${_id}`)
        return this.getDocumentsByPath(_paths);
    }

    /**
     *
     * @param {String[]} _paths
     * @returns {Promise<DatabaseDocument[]>}
     */
    async getDocumentsByPath(_paths) {
        if (!_paths || _paths.length === 0) {
            return [];
        }
        let docRefs = _paths.map(_path => this.db.doc(_path));
        let snapshot = await this.db.getAll(...docRefs);
        return snapshot.map(this._documentSnapshotToEntity);
    }

    /**
     * Parse DocumentSnapshot and transform it into Entity (that has _id, _path and all the data)
     * @param doc
     * @returns {(*&{_id, _path})|null}
     * @private
     */
    _documentSnapshotToEntity(doc){
        if (!doc.exists) {
            return null;
        }
        return {_id: doc.id, _path: doc.ref.path, ...doc.data()}
    }

    /**
     *
     * @param _companyId
     * @param collection
     * @param conditions
     * @param fields
     * @returns {Promise<DatabaseDocument[]>}
     */
    async runQuery(_companyId, collection, conditions = [], fields=[]) {
        let _pathCollection = _companyId === '' || _companyId === 'default' ? collection : `company/${_companyId}/${collection}`;
        let query = this.db.collection(_pathCollection).where('_deleted', '==', null);
        for (let condition of conditions) {
            query = query.where(condition[0], condition[1], condition[2])
        }
        if (fields && fields.length) {
            query = query.select(...fields)
        }
        return this.processDocuments(await query.get());
    }
    /**
     *
     * @param _companyId
     * @param collection
     * @param conditions
     * @param fields
     * @returns {Promise<DatabaseDocument[]>}
     */
    async runQueryNoDeleted(_companyId, collection, conditions = [], fields=[]) {
        let _pathCollection = _companyId === '' || _companyId === 'default' ? collection : `company/${_companyId}/${collection}`;
        let query = this.db.collection(_pathCollection);
        for (let condition of conditions) {
            query = query.where(condition[0], condition[1], condition[2])
        }
        if (fields && fields.length) {
            query = query.select(...fields)
        }
        return this.processDocuments(await query.get());
    }


    async addUserHistory(type, params){
        this._userHistory.push({
            type,
            params,
            user: (await this.getUser())?.email ?? "",
            date: new Date()
        })
    }
    async saveUserHistory(){
        if (this._userHistory.length === 0) {
            return [];
        }

        return Promise.all(this._userHistory.map(async (v)=>{
            this.cleanObject(v);
            //console.log('Saving user history', v);
            let doc = await this.db.collection(`company/${this._companyId}/userHistory`).add(v);
            return {
                _id: doc.id,
                _path: doc.path,
                ...v
            };
        }))
    }
}

module.exports = Servlet;
