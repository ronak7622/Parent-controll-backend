import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { Blog, IBlogTranslation } from '../models/Blog';
import { normalizeLangCode } from '../utils/lang';
import { sanitizeBlogHtml } from '../utils/htmlSanitizer';

function resolveTranslation(doc: any, lang: string): IBlogTranslation {
  const translations = doc?.translations;
  if (!translations || typeof translations !== 'object') return {};
  return (
    translations[lang] ||
    translations[lang.toLowerCase()] ||
    translations['en'] ||
    {}
  );
}

function mapBlogListItem(doc: any, lang: string) {
  const tr = resolveTranslation(doc, lang);
  const faqs = Array.isArray(tr.faqs) && tr.faqs.length > 0 ? tr.faqs : doc.faqs || [];

  return {
    id: String(doc._id),
    slug: doc.slug,
    title: tr.title || doc.title,
    excerpt: tr.excerpt || doc.excerpt || '',
    category: doc.category || 'Guides',
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    coverImageUrl: doc.coverImageUrl || null,
    coverImageAlt: tr.coverImageAlt || doc.coverImageAlt || null,
    authorName: doc.authorName || 'ChildProtect Team',
    publishedAt: doc.publishedAt ? new Date(doc.publishedAt).toISOString() : '',
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
    readMinutes: Number(doc.readMinutes || 5),
    seoTitle: tr.seoTitle || doc.seoTitle || null,
    seoDescription: tr.seoDescription || doc.seoDescription || null,
    isFeatured: Boolean(doc.isFeatured),
    viewsCount: Number(doc.viewsCount || 0),
    faqs,
  };
}

export const getPublicBlogs = async (req: Request, res: Response) => {
  try {
    const lang = normalizeLangCode(
      req.query.lang || req.headers['accept-language'] || 'en'
    );
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';

    const filter: Record<string, any> = { status: 'published' };
    if (category) {
      filter.category = category;
    }

    const skip = (page - 1) * limit;

    const [docs, total] = await Promise.all([
      Blog.find(filter)
        .select('-contentHtml -translations.contentHtml')
        .sort({ isFeatured: -1, publishedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Blog.countDocuments(filter),
    ]);

    const blogs = docs.map((d) => mapBlogListItem(d, lang));
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return res.json({
      success: true,
      blogs,
      total,
      page,
      totalPages,
    });
  } catch (err: any) {
    console.error('[BlogController] getPublicBlogs error:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Failed to load blogs' });
  }
};

export const getPublicBlogSlugs = async (_req: Request, res: Response) => {
  try {
    const docs = await Blog.find({ status: 'published' })
      .select('slug updatedAt publishedAt')
      .sort({ publishedAt: -1 })
      .limit(5000)
      .lean();

    const slugs = docs.map((d: any) => ({
      slug: d.slug,
      updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null,
      publishedAt: d.publishedAt ? new Date(d.publishedAt).toISOString() : null,
    }));

    return res.json({ success: true, slugs });
  } catch (err: any) {
    console.error('[BlogController] getPublicBlogSlugs error:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Failed to load blog slugs' });
  }
};

export const getPublicBlogBySlug = async (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    if (!slug) {
      return res.status(404).json({ success: false, error: 'Blog post not found' });
    }

    const lang = normalizeLangCode(
      req.query.lang || req.headers['accept-language'] || 'en'
    );

    const doc: any = await Blog.findOne({ slug, status: 'published' }).lean();
    if (!doc) {
      return res.status(404).json({ success: false, error: 'Blog post not found' });
    }

    // Non-blocking view counter increment
    Blog.updateOne({ _id: doc._id }, { $inc: { viewsCount: 1 } }).catch(() => {});

    const tr = resolveTranslation(doc, lang);
    const rawHtml = tr.contentHtml || doc.contentHtml || '';

    const blog = {
      ...mapBlogListItem(doc, lang),
      contentHtml: sanitizeBlogHtml(rawHtml),
    };

    return res.json({ success: true, blog });
  } catch (err: any) {
    console.error('[BlogController] getPublicBlogBySlug error:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Failed to load blog post' });
  }
};

function sanitizeTranslationsMap(rawTranslations: any): Record<string, IBlogTranslation> {
  const out: Record<string, IBlogTranslation> = {};
  if (!rawTranslations || typeof rawTranslations !== 'object') return out;
  for (const [langKey, val] of Object.entries(rawTranslations)) {
    if (!val || typeof val !== 'object') continue;
    const t = val as IBlogTranslation;
    const cleanLang = normalizeLangCode(langKey);
    out[cleanLang] = {
      title: typeof t.title === 'string' ? t.title.trim() : '',
      excerpt: typeof t.excerpt === 'string' ? t.excerpt.trim() : '',
      contentHtml: typeof t.contentHtml === 'string' ? sanitizeBlogHtml(t.contentHtml) : '',
      seoTitle: typeof t.seoTitle === 'string' && t.seoTitle.trim() ? t.seoTitle.trim() : undefined,
      seoDescription: typeof t.seoDescription === 'string' && t.seoDescription.trim() ? t.seoDescription.trim() : undefined,
      coverImageAlt: typeof t.coverImageAlt === 'string' && t.coverImageAlt.trim() ? t.coverImageAlt.trim() : undefined,
      faqs: Array.isArray(t.faqs) ? t.faqs : undefined,
    };
  }
  return out;
}

export const getAdminBlogs = async (_req: Request, res: Response) => {
  try {
    const docs = await Blog.find({})
      .sort({ updatedAt: -1, createdAt: -1 })
      .limit(500)
      .lean();
    const blogs = docs.map((d: any) => ({
      ...d,
      id: String(d._id),
    }));
    return res.json({ success: true, blogs });
  } catch (err: any) {
    console.error('[BlogController] getAdminBlogs error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to load admin blogs' });
  }
};

export const createAdminBlog = async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const slug = String(body.slug || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');

    if (!slug) {
      return res.status(400).json({ success: false, message: 'Valid slug is required' });
    }

    const existing = await Blog.findOne({ slug }).lean();
    if (existing) {
      return res.status(409).json({ success: false, message: `A blog post with slug "${slug}" already exists` });
    }

    const translations = sanitizeTranslationsMap(body.translations);
    const enTr = translations.en;
    const title = (enTr?.title || body.title || '').trim();
    const excerpt = (enTr?.excerpt || body.excerpt || '').trim();
    const contentHtml = enTr?.contentHtml || sanitizeBlogHtml(String(body.contentHtml || ''));

    if (!title) {
      return res.status(400).json({ success: false, message: 'English title is required' });
    }

    const created = await Blog.create({
      slug,
      status: body.status === 'published' ? 'published' : 'draft',
      title,
      excerpt,
      contentHtml,
      category: typeof body.category === 'string' && body.category.trim() ? body.category.trim() : 'Guides',
      tags: Array.isArray(body.tags) ? body.tags.map((t: any) => String(t).trim()).filter(Boolean) : [],
      coverImageUrl: body.coverImageUrl ? String(body.coverImageUrl).trim() : null,
      coverImageAlt: body.coverImageAlt ? String(body.coverImageAlt).trim() : null,
      authorName: typeof body.authorName === 'string' && body.authorName.trim() ? body.authorName.trim() : 'ChildProtect Team',
      publishedAt: body.publishedAt ? new Date(body.publishedAt) : new Date(),
      readMinutes: Math.max(1, Number(body.readMinutes) || 5),
      seoTitle: enTr?.seoTitle || null,
      seoDescription: enTr?.seoDescription || null,
      isFeatured: Boolean(body.isFeatured),
      faqs: Array.isArray(body.faqs) ? body.faqs : [],
      translations,
    });

    const blogObj: any = created.toObject();
    blogObj.id = String(created._id);
    return res.status(201).json({ success: true, blog: blogObj });
  } catch (err: any) {
    console.error('[BlogController] createAdminBlog error:', err?.message || err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to create blog post' });
  }
};

export const updateAdminBlog = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid blog ID' });
    }
    const existing: any = await Blog.findById(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }

    const body = req.body || {};
    let nextSlug = existing.slug;
    if (typeof body.slug === 'string' && body.slug.trim()) {
      nextSlug = body.slug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (!nextSlug) {
        return res.status(400).json({ success: false, message: 'Valid slug is required' });
      }
      if (nextSlug !== existing.slug) {
        const dup = await Blog.findOne({ slug: nextSlug, _id: { $ne: id } }).lean();
        if (dup) {
          return res.status(409).json({ success: false, message: `A blog post with slug "${nextSlug}" already exists` });
        }
      }
    }

    const translations = body.translations
      ? sanitizeTranslationsMap(body.translations)
      : existing.translations;
    const enTr = translations?.en;

    existing.slug = nextSlug;
    if (body.status === 'draft' || body.status === 'published') {
      existing.status = body.status;
    }
    if (typeof body.category === 'string' && body.category.trim()) {
      existing.category = body.category.trim();
    }
    if (Array.isArray(body.tags)) {
      existing.tags = body.tags.map((t: any) => String(t).trim()).filter(Boolean);
    }
    if (body.coverImageUrl !== undefined) {
      existing.coverImageUrl = body.coverImageUrl ? String(body.coverImageUrl).trim() : null;
    }
    if (body.coverImageAlt !== undefined) {
      existing.coverImageAlt = body.coverImageAlt ? String(body.coverImageAlt).trim() : null;
    }
    if (typeof body.authorName === 'string' && body.authorName.trim()) {
      existing.authorName = body.authorName.trim();
    }
    if (body.publishedAt) {
      existing.publishedAt = new Date(body.publishedAt);
    }
    if (body.readMinutes !== undefined) {
      existing.readMinutes = Math.max(1, Number(body.readMinutes) || 5);
    }
    if (body.isFeatured !== undefined) {
      existing.isFeatured = Boolean(body.isFeatured);
    }
    if (Array.isArray(body.faqs)) {
      existing.faqs = body.faqs;
    }

    existing.translations = translations;
    if (enTr?.title) existing.title = enTr.title;
    if (enTr?.excerpt !== undefined) existing.excerpt = enTr.excerpt;
    if (enTr?.contentHtml !== undefined) existing.contentHtml = enTr.contentHtml;
    if (enTr?.seoTitle !== undefined) existing.seoTitle = enTr.seoTitle || null;
    if (enTr?.seoDescription !== undefined) existing.seoDescription = enTr.seoDescription || null;

    await existing.save();

    const blogObj: any = existing.toObject();
    blogObj.id = String(existing._id);
    return res.json({ success: true, blog: blogObj });
  } catch (err: any) {
    console.error('[BlogController] updateAdminBlog error:', err?.message || err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to update blog post' });
  }
};

export const deleteAdminBlog = async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid blog ID' });
    }
    const deleted = await Blog.findByIdAndDelete(id).lean();
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Blog post not found' });
    }
    return res.json({ success: true });
  } catch (err: any) {
    console.error('[BlogController] deleteAdminBlog error:', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to delete blog post' });
  }
};
