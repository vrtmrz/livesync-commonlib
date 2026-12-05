import IDBPouch from "pouchdb-adapter-idb";
//@ts-ignore
import INDEXEDDBPouch from "pouchdb-adapter-indexeddb";
import { PouchDB } from "./pouchdb-http.ts";

PouchDB.plugin(IDBPouch).plugin(INDEXEDDBPouch);

export { PouchDB };
