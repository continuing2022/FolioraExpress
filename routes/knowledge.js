const express = require("express");
const multer = require("multer");
const repo = require("../repositories/knowledgeRepo");
const { importFile, importLink } = require("../services/knowledgeImport");
const { MAX_FILE_BYTES } = require("../services/attachmentParser");
const { authMiddleware } = require("../utils/auth");
const { sendError, sendInternalError } = require("../utils/response");

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  defParamCharset: "utf8",
  limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 0 },
}).single("file");

router.use(authMiddleware, (_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

function handle(action) {
  return async (req, res) => {
    try {
      await action(req, res);
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") return sendError(res, 409, "这条资料已存在，可在列表中更新");
      if (error.statusCode) return sendError(res, error.statusCode, error.message);
      return sendInternalError(res, error);
    }
  };
}

function readUpload(req, res, next) {
  upload(req, res, (error) => {
    if (!error) return next();
    if (error.code === "LIMIT_FILE_SIZE") return sendError(res, 413, "文件不能超过 5 MB");
    return sendError(res, 400, "上传失败，请每次上传一个文件");
  });
}

async function findSource(req, res, kind) {
  const source = await repo.get(req.user.id, req.params.id);
  if (!source || source.kind !== kind) {
    sendError(res, 404, "资料不存在");
    return null;
  }
  return source;
}

async function replaceSource(req, res, source, updated) {
  if (!(await repo.replace(req.user.id, source, updated))) {
    return sendError(res, 409, "资料已更新或删除，请刷新列表后重试");
  }
  return res.sendStatus(204);
}

router.param("id", (_req, res, next, id) => {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) {
    return sendError(res, 404, "资料不存在");
  }
  return next();
});

router.get("/", handle(async (req, res) => {
  res.json({ sources: await repo.list(req.user.id), maxSources: repo.MAX_SOURCES });
}));

router.post("/files", readUpload, handle(async (req, res) => {
  res.status(201).json(await repo.create(req.user.id, await importFile(req.file)));
}));

router.post("/links", handle(async (req, res) => {
  res.status(201).json(await repo.create(req.user.id, await importLink(req.body?.url)));
}));

router.put("/:id/file", readUpload, handle(async (req, res) => {
  const source = await findSource(req, res, "file");
  if (source) await replaceSource(req, res, source, await importFile(req.file));
}));

router.post("/:id/refresh", handle(async (req, res) => {
  const source = await findSource(req, res, "url");
  if (source) await replaceSource(req, res, source, await importLink(source.url));
}));

router.delete("/:id", handle(async (req, res) => {
  if (!(await repo.remove(req.user.id, req.params.id))) return sendError(res, 404, "资料不存在");
  return res.sendStatus(204);
}));

module.exports = router;
