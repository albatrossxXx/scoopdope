import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseFilePipeBuilder,
  Post,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Request, Response } from 'express';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../prisma/prisma.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { Role } from '../auth/role.enum';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const AdmZip = require('adm-zip');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { XMLParser, XMLBuilder } = require('fast-xml-parser');

const SCORM_2004_NAMESPACE = 'http://www.imsglobal.org/xsd/imscp_v1p1';
const SCORM_2004_SCHEMA_VERSION = '2004 4th Edition';
const SCORM_2004_SCHEMA_LOCATION =
  'http://www.imsglobal.org/xsd/imscp_v1p1 imscp_v1p1.xsd';

export interface ScormResource {
  identifier: string;
  type: string;
  href?: string;
  files: string[];
}

export interface ScormItem {
  identifier: string;
  title: string;
  identifierref?: string;
  children: ScormItem[];
}

export interface ScormOrganization {
  identifier: string;
  title: string;
  items: ScormItem[];
}

export interface ParsedScormManifest {
  identifier: string;
  title: string;
  version: string;
  organizations: ScormOrganization[];
  resources: ScormResource[];
}

export interface ScormLessonNode {
  title: string;
  href?: string;
  resourceIdentifier?: string;
  children: ScormLessonNode[];
}

export interface ScormModuleNode {
  title: string;
  lessons: ScormLessonNode[];
}

export interface ScormImportResult {
  courseId: string;
  title: string;
  moduleCount: number;
  lessonCount: number;
  quizQuestionCount: number;
}

@Injectable()
export class ScormManifestParser {
  private readonly parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    parseAttributeValue: false,
    parseTagValue: false,
    trimValues: true,
    isArray: (name: string) =>
      ['organization', 'item', 'resource', 'file', 'dependency'].includes(name),
  });

  parse(xml: string): ParsedScormManifest {
    if (!xml || typeof xml !== 'string' || xml.trim().length === 0) {
      throw new BadRequestException('Invalid SCORM manifest: imsmanifest.xml is empty');
    }

    let doc: any;
    try {
      doc = this.parser.parse(xml);
    } catch (err: any) {
      throw new BadRequestException(
        `Invalid SCORM manifest: failed to parse XML (${err?.message ?? 'unknown error'})`,
      );
    }

    const manifest = doc?.manifest;
    if (!manifest) {
      throw new BadRequestException(
        'Invalid SCORM manifest: missing root <manifest> element',
      );
    }

    const namespace = manifest['@_xmlns'];
    if (!namespace) {
      throw new BadRequestException(
        'Invalid SCORM manifest: missing SCORM 2004 namespace declaration on <manifest>',
      );
    }
    if (namespace !== SCORM_2004_NAMESPACE) {
      throw new BadRequestException(
        `Invalid SCORM manifest: unsupported namespace "${namespace}", expected SCORM 2004 namespace "${SCORM_2004_NAMESPACE}"`,
      );
    }

    const identifier = manifest['@_identifier'];
    if (!identifier) {
      throw new BadRequestException(
        'Invalid SCORM manifest: missing required "identifier" attribute on <manifest>',
      );
    }

    const version = manifest['@_version'] ?? '1.0';
    const metadata = manifest.metadata ?? {};
    const title =
      this.extractText(metadata?.['#text']) ??
      this.extractText(manifest?.organizations?.organization?.[0]?.title) ??
      'Imported Course';

    const organizationsRaw = manifest?.organizations?.organization;
    if (!organizationsRaw || !Array.isArray(organizationsRaw) || organizationsRaw.length === 0) {
      throw new BadRequestException(
        'Invalid SCORM manifest: missing <organizations> with at least one <organization>',
      );
    }

    const organizations: ScormOrganization[] = organizationsRaw.map((org: any) => {
      const orgIdentifier = org['@_identifier'];
      if (!orgIdentifier) {
        throw new BadRequestException(
          'Invalid SCORM manifest: <organization> is missing required "identifier" attribute',
        );
      }
      const orgTitle = this.extractText(org?.title) ?? 'Untitled Organization';
      const items = this.mapItems(org?.item ?? []);
      return { identifier: orgIdentifier, title: orgTitle, items };
    });

    const resourcesRaw = manifest?.resources?.resource ?? [];
    if (!Array.isArray(resourcesRaw)) {
      throw new BadRequestException(
        'Invalid SCORM manifest: <resources> element is malformed',
      );
    }

    const resources: ScormResource[] = resourcesRaw.map((res: any) => {
      const resIdentifier = res['@_identifier'];
      if (!resIdentifier) {
        throw new BadRequestException(
          'Invalid SCORM manifest: <resource> is missing required "identifier" attribute',
        );
      }
      const filesRaw = res?.file ?? [];
      const files = (Array.isArray(filesRaw) ? filesRaw : [filesRaw])
        .map((f: any) => f?.['@_href'])
        .filter((href: any): href is string => typeof href === 'string' && href.length > 0);
      return {
        identifier: resIdentifier,
        type: res['@_type'] ?? 'webcontent',
        href: res['@_href'],
        files,
      };
    });

    return {
      identifier,
      title,
      version,
      organizations,
      resources,
    };
  }

  private mapItems(itemsRaw: any[]): ScormItem[] {
    if (!Array.isArray(itemsRaw)) {
      return [];
    }
    return itemsRaw.map((item: any) => {
      const itemIdentifier = item['@_identifier'];
      if (!itemIdentifier) {
        throw new BadRequestException(
          'Invalid SCORM manifest: <item> is missing required "identifier" attribute',
        );
      }
      const title = this.extractText(item?.title) ?? 'Untitled Item';
      return {
        identifier: itemIdentifier,
        title,
        identifierref: item['@_identifierref'],
        children: this.mapItems(item?.item ?? []),
      };
    });
  }

  private extractText(value: any): string | undefined {
    if (value == null) return undefined;
    if (typeof value === 'string') return value.trim() || undefined;
    if (typeof value === 'object') {
      const text = value['#text'];
      if (typeof text === 'string') return text.trim() || undefined;
    }
    return undefined;
  }

  validateResources(manifest: ParsedScormManifest, zip: any): void {
    const resourceById = new Map<string, ScormResource>();
    for (const res of manifest.resources) {
      resourceById.set(res.identifier, res);
    }

    const referencedIdentifiers = new Set<string>();
    const collectRefs = (items: ScormItem[]) => {
      for (const item of items) {
        if (item.identifierref) {
          referencedIdentifiers.add(item.identifierref);
        }
        collectRefs(item.children);
      }
    };
    for (const org of manifest.organizations) {
      collectRefs(org.items);
    }

    for (const ref of referencedIdentifiers) {
      if (!resourceById.has(ref)) {
        throw new BadRequestException(
          `Invalid SCORM manifest: item references unknown resource "${ref}"`,
        );
      }
    }

    const entryNames = new Set<string>(
      zip.getEntries().map((e: any) => String(e.entryName).replace(/^\.\//, '')),
    );

    for (const res of manifest.resources) {
      const candidateFiles = new Set<string>();
      if (res.href) candidateFiles.add(res.href);
      for (const f of res.files) candidateFiles.add(f);

      if (candidateFiles.size === 0) {
        throw new BadRequestException(
          `Invalid SCORM manifest: resource "${res.identifier}" does not reference any files`,
        );
      }

      for (const file of candidateFiles) {
        const normalized = file.replace(/^\.\//, '');
        if (!entryNames.has(normalized)) {
          throw new BadRequestException(
            `Missing resource file "${file}" referenced by resource "${res.identifier}"`,
          );
        }
      }
    }
  }
}

@Injectable()
export class ScormImporter {
  constructor(
    private readonly prisma: PrismaService,
    private readonly parser: ScormManifestParser,
  ) {}

  async importFromZip(buffer: Buffer, userId: string): Promise<ScormImportResult> {
    if (!buffer || buffer.length === 0) {
      throw new BadRequestException('Invalid SCORM package: uploaded file is empty');
    }

    let zip: any;
    try {
      zip = new AdmZip(buffer);
    } catch (err: any) {
      throw new BadRequestException(
        `Invalid SCORM package: file is not a valid zip archive (${err?.message ?? 'unknown error'})`,
      );
    }

    const manifestEntry = zip
      .getEntries()
      .find((e: any) => String(e.entryName).replace(/^\.\//, '') === 'imsmanifest.xml');
    if (!manifestEntry) {
      throw new BadRequestException(
        'Invalid SCORM package: imsmanifest.xml not found at package root',
      );
    }

    const manifestXml = manifestEntry.getData().toString('utf8');
    const manifest = this.parser.parse(manifestXml);
    this.parser.validateResources(manifest, zip);

    const primaryOrg = manifest.organizations[0];
    const modules = this.buildModules(primaryOrg.items, manifest);

    const quizQuestions = this.extractQuizQuestions(zip, manifest);

    const course = await this.prisma.course.create({
      data: {
        title: manifest.title || primaryOrg.title || 'Imported Course',
        description: `Imported from SCORM 2004 package (${manifest.identifier})`,
        status: 'DRAFT',
        ownerId: userId,
        modules: {
          create: modules.map((mod, modIndex) => ({
            title: mod.title,
            position: modIndex,
            lessons: {
              create: mod.lessons.map((lesson, lessonIndex) => ({
                title: lesson.title,
                position: lessonIndex,
                content: lesson.href ? `scorm://${lesson.href}` : '',
              })),
            },
          })),
        },
      },
      include: {
        modules: { include: { lessons: true } },
      },
    });

    let lessonCount = 0;
    for (const mod of course.modules ?? []) {
      lessonCount += mod.lessons?.length ?? 0;
    }

    return {
      courseId: course.id,
      title: course.title,
      moduleCount: course.modules?.length ?? 0,
      lessonCount,
      quizQuestionCount: quizQuestions.length,
    };
  }

  private buildModules(items: ScormItem[], manifest: ParsedScormManifest): ScormModuleNode[] {
    const resourceById = new Map<string, ScormResource>();
    for (const res of manifest.resources) {
      resourceById.set(res.identifier, res);
    }

    const toLesson = (item: ScormItem): ScormLessonNode => {
      const resource = item.identifierref ? resourceById.get(item.identifierref) : undefined;
      return {
        title: item.title,
        href: resource?.href,
        resourceIdentifier: item.identifierref,
        children: item.children.map(toLesson),
      };
    };

    return items.map((item) => {
      const lessons = item.children.length > 0 ? item.children.map(toLesson) : [toLesson(item)];
      return {
        title: item.title,
        lessons,
      };
    });
  }

  private extractQuizQuestions(zip: any, manifest: ParsedScormManifest): any[] {
    const questions: any[] = [];
    for (const res of manifest.resources) {
      const files = new Set<string>();
      if (res.href) files.add(res.href);
      for (const f of res.files) files.add(f);
      for (const file of files) {
        if (!file.toLowerCase().endsWith('.xml')) continue;
        const entry = zip
          .getEntries()
          .find((e: any) => String(e.entryName).replace(/^\.\//, '') === file.replace(/^\.\//, ''));
        if (!entry) continue;
        try {
          const xml = entry.getData().toString('utf8');
          if (!/<question/i.test(xml)) continue;
          const parser = new XMLParser({
            ignoreAttributes: false,
            attributeNamePrefix: '@_',
            isArray: (name: string) => ['question', 'choice'].includes(name),
          });
          const doc = parser.parse(xml);
          const rawQuestions = doc?.questions?.question ?? doc?.assessment?.question ?? [];
          for (const q of Array.isArray(rawQuestions) ? rawQuestions : [rawQuestions]) {
            const text = typeof q?.text === 'string' ? q.text : q?.text?.['#text'];
            if (!text) continue;
            const choices = (q?.choice ?? []).map((c: any) => ({
              text: typeof c === 'string' ? c : c?.['#text'] ?? '',
              correct: c?.['@_correct'] === 'true',
            }));
            questions.push({ text, choices });
          }
        } catch {
          // Ignore unparseable auxiliary XML files.
        }
      }
    }
    return questions;
  }
}

@Injectable()
export class ScormExporter {
  constructor(private readonly prisma: PrismaService) {}

  async exportCourse(courseId: string, userId: string): Promise<Buffer> {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: {
        modules: {
          orderBy: { position: 'asc' },
          include: { lessons: { orderBy: { position: 'asc' } } },
        },
      },
    });

    if (!course) {
      throw new NotFoundException(`Course "${courseId}" not found`);
    }
    if (course.ownerId !== userId) {
      throw new ForbiddenException('You do not have permission to export this course');
    }

    const zip = new AdmZip();
    const manifestXml = this.buildManifest(course);
    zip.addFile('imsmanifest.xml', Buffer.from(manifestXml, 'utf8'));

    const modules = course.modules ?? [];
    modules.forEach((mod, modIndex) => {
      const modDir = `content/module-${modIndex + 1}`;
      const lessons = mod.lessons ?? [];
      lessons.forEach((lesson, lessonIndex) => {
        const fileName = `lesson-${lessonIndex + 1}.html`;
        const html = this.buildLessonHtml(lesson.title, lesson.content ?? '');
        zip.addFile(`${modDir}/${fileName}`, Buffer.from(html, 'utf8'));
      });
    });

    return zip.toBuffer();
  }

  private buildManifest(course: any): string {
    const escape = (value: string) =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');

    const modules = course.modules ?? [];
    const resources: string[] = [];
    const orgItems: string[] = [];

    modules.forEach((mod: any, modIndex: number) => {
      const modDir = `content/module-${modIndex + 1}`;
      const lessons = mod.lessons ?? [];
      const lessonItems: string[] = [];

      lessons.forEach((lesson: any, lessonIndex: number) => {
        const fileName = `lesson-${lessonIndex + 1}.html`;
        const href = `${modDir}/${fileName}`;
        const resId = `RES-M${modIndex + 1}-L${lessonIndex + 1}`;
        const itemId = `ITEM-M${modIndex + 1}-L${lessonIndex + 1}`;

        resources.push(
          `    <resource identifier="${resId}" type="webcontent" adlcp:scormType="sco" href="${escape(href)}">\n` +
            `      <file href="${escape(href)}" />\n` +
            `    </resource>`,
        );

        lessonItems.push(
          `      <item identifier="${itemId}" identifierref="${resId}">\n` +
            `        <title>${escape(lesson.title)}</title>\n` +
            `      </item>`,
        );
      });

      orgItems.push(
        `    <item identifier="ITEM-M${modIndex + 1}">\n` +
          `      <title>${escape(mod.title)}</title>\n` +
          lessonItems.join('\n') +
          `\n    </item>`,
      );
    });

    return (
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<manifest identifier="SCOOPDOPE-${escape(course.id)}" version="1.0"\n` +
      `  xmlns="${SCORM_2004_NAMESPACE}"\n` +
      `  xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_v1p3"\n` +
      `  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"\n` +
      `  xsi:schemaLocation="${SCORM_2004_SCHEMA_LOCATION}">\n` +
      `  <metadata>\n` +
      `    <schema>ADL SCORM</schema>\n` +
      `    <schemaversion>${SCORM_2004_SCHEMA_VERSION}</schemaversion>\n` +
      `  </metadata>\n` +
      `  <organizations default="ORG-1">\n` +
      `    <organization identifier="ORG-1">\n` +
      `      <title>${escape(course.title)}</title>\n` +
      orgItems.join('\n') +
      `\n    </organization>\n` +
      `  </organizations>\n` +
      `  <resources>\n` +
      resources.join('\n') +
      `\n  </resources>\n` +
      `</manifest>\n`
    );
  }

  private buildLessonHtml(title: string, content: string): string {
    const escape = (value: string) =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    return (
      `<!DOCTYPE html>\n` +
      `<html lang="en">\n` +
      `<head>\n` +
      `  <meta charset="utf-8" />\n` +
      `  <title>${escape(title)}</title>\n` +
      `</head>\n` +
      `<body>\n` +
      `  <h1>${escape(title)}</h1>\n` +
      `  <div>${escape(content)}</div>\n` +
      `</body>\n` +
      `</html>\n`
    );
  }
}

@Controller()
@UseGuards(JwtAuthGuard)
export class ScormController {
  constructor(
    private readonly importer: ScormImporter,
    private readonly exporter: ScormExporter,
  ) {}

  @Post('api/v1/import/scorm')
  @Roles(Role.INSTRUCTOR, Role.ADMIN)
  @UseGuards(RolesGuard)
  @UseInterceptors(FileInterceptor('file'))
  async importScorm(
    @UploadedFile(
      new ParseFilePipeBuilder()
        .addMaxSizeValidator({ maxSize: 50 * 1024 * 1024 })
        .build({ fileIsRequired: true }),
    )
    file: Express.Multer.File,
    @Req() req: Request & { user: { id: string } },
  ): Promise<ScormImportResult> {
    if (!file) {
      throw new BadRequestException('Invalid SCORM package: no file uploaded');
    }
    const originalName = file.originalname ?? '';
    if (!originalName.toLowerCase().endsWith('.zip')) {
      throw new BadRequestException('Invalid SCORM package: file must be a .zip archive');
    }
    return this.importer.importFromZip(file.buffer, req.user.id);
  }

  @Get('api/v1/courses/:id/export/scorm')
  async exportScorm(
    @Param('id') id: string,
    @Req() req: Request & { user: { id: string } },
    @Res() res: Response,
  ): Promise<void> {
    const buffer = await this.exporter.exportCourse(id, req.user.id);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="course-${id}-scorm2004.zip"`,
    );
    res.setHeader('Content-Length', String(buffer.length));
    res.end(buffer);
  }
}

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [ScormController],
  providers: [ScormManifestParser, ScormImporter, ScormExporter],
  exports: [ScormManifestParser, ScormImporter, ScormExporter],
})
export class ScormModule {}