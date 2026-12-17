import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { UpdateLibraryDto } from './dto/update-library.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import appConfig from '../../../config/app.config';
import {
  InitVideoUploadDto,
  MAX_LIBRARY_UPLOAD_BYTES,
} from './dto/init-video-upload.dto';
import { SojebStorage } from 'src/common/lib/Disk/SojebStorage';
import {
  VideoStatus,
  MediaType,
  VideoType,
  Visibility,
} from 'prisma/generated/enums';
import { LibraryQueryStatus, QueryLibraryDto } from './dto/query-library.dto';
import { Prisma } from 'prisma/generated/client';
import { CreateCategoryDto } from './dto/create-category.dto';

import { ActivityRepository } from 'src/common/repository/activity/activity.repository';
import { NotificationRepository } from 'src/common/repository/notification/notification.repository';

@Injectable()
export class LibraryService {
  private readonly logger = new Logger(LibraryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly activityRepository: ActivityRepository,
    private readonly notificationRepository: NotificationRepository,
  ) {}

  async initUpload(
    initVideoUploadDto: InitVideoUploadDto,
    thumbnailFile?: Express.Multer.File,
  ) {
    const { filename } = initVideoUploadDto;
    const extension = filename.split('.').pop();
    const key = `${appConfig().storageUrl.tempVideo}${Date.now()}-${Math.random().toString(36).substring(7)}.${extension}`;

    const mediaType =
      initVideoUploadDto.media_type || this.getMediaTypeFromFilename(filename);

    if (
      initVideoUploadDto.type === VideoType.PRESCRIBABLE &&
      mediaType !== MediaType.VIDEO
    ) {
      throw new Error('Prescribable library items must be videos');
    }

    const contentType = this.getContentType(filename);
    const uploadUrl = await SojebStorage.getSignedUrl(key, 3600, contentType);

    let thumbnailUrl = null;
    if (mediaType === MediaType.VIDEO && thumbnailFile) {
      const thumbExtension = thumbnailFile.originalname.split('.').pop();
      const thumbKey = `${appConfig().storageUrl.thumbnail}${Date.now()}-${Math.random().toString(36).substring(7)}.${thumbExtension}`;
      await SojebStorage.put(
        thumbKey,
        thumbnailFile.buffer,
        thumbnailFile.mimetype,
      );
      thumbnailUrl = thumbKey;
    }

    const video = await this.prisma.video.create({
      data: {
        title: 'Untitled',
        url: key,
        status: VideoStatus.UPLOADING,
        thumbnail_url: thumbnailUrl,
        duration:
          mediaType === MediaType.VIDEO
            ? initVideoUploadDto.duration || 0
            : null,
        type: initVideoUploadDto.type,
        visibility: initVideoUploadDto.visibility,
        media_type: mediaType,
      },
    });

    await this.activityRepository.createActivity(
      'Media Upload Started',
      `A new media upload has been initiated. Type: ${mediaType}`,
    );

    return {
      success: true,
      message: 'Media upload initialized successfully',
      data: {
        video_id: video.id,
        upload_url: uploadUrl,
        content_type: contentType,
        max_size_bytes: MAX_LIBRARY_UPLOAD_BYTES,
        status: video.status,
        media_type: video.media_type,
        thumbnail_url:
          video.thumbnail_url ||
          (video.media_type === MediaType.IMAGE ? video.url : null)
            ? SojebStorage.url(
                video.thumbnail_url ||
                  (video.media_type === MediaType.IMAGE ? video.url : null),
              )
            : null,
      },
    };
  }

  async initReupload(
    id: string,
    initVideoUploadDto: InitVideoUploadDto,
    thumbnailFile?: Express.Multer.File,
  ) {
    const existingVideo = await this.prisma.video.findUnique({ where: { id } });
    if (!existingVideo) throw new Error('Video not found');

    const { filename } = initVideoUploadDto;
    const extension = filename.split('.').pop();
    const key = `${appConfig().storageUrl.tempVideo}${Date.now()}-${Math.random().toString(36).substring(7)}.${extension}`;

    const mediaType =
      initVideoUploadDto.media_type || this.getMediaTypeFromFilename(filename);

    if (
      (initVideoUploadDto.type || existingVideo.type) ===
        VideoType.PRESCRIBABLE &&
      mediaType !== MediaType.VIDEO
    ) {
      throw new Error('Prescribable library items must be videos');
    }

    const contentType = this.getContentType(filename);
    const uploadUrl = await SojebStorage.getSignedUrl(key, 3600, contentType);

    let thumbnailUrl = existingVideo.thumbnail_url;

    if (mediaType === MediaType.VIDEO) {
      if (thumbnailFile) {
        // Delete old thumbnail if it exists
        if (existingVideo.thumbnail_url) {
          try {
            await SojebStorage.delete(existingVideo.thumbnail_url);
          } catch (e) {}
        }

        const thumbExtension = thumbnailFile.originalname.split('.').pop();
        const thumbKey = `${appConfig().storageUrl.thumbnail}${Date.now()}-${Math.random().toString(36).substring(7)}.${thumbExtension}`;
        await SojebStorage.put(
          thumbKey,
          thumbnailFile.buffer,
          thumbnailFile.mimetype,
        );
        thumbnailUrl = thumbKey;
      }
    } else {
      // For non-videos, we should not have a thumbnail
      thumbnailUrl = null;
    }

    const updatedVideo = await this.prisma.video.update({
      where: { id },
      data: {
        url: key,
        status: VideoStatus.UPLOADING,
        thumbnail_url: thumbnailUrl,
        duration:
          mediaType === MediaType.VIDEO
            ? (initVideoUploadDto.duration ?? existingVideo.duration)
            : null,
        type: initVideoUploadDto.type ?? existingVideo.type,
        visibility: initVideoUploadDto.visibility ?? existingVideo.visibility,
        media_type: mediaType,
      },
    });

    await this.activityRepository.createActivity(
      'Media Re-upload Started',
      `Re-upload initiated for media "${existingVideo.title || 'Untitled'}".`,
    );

    return {
      success: true,
      message: 'Media upload re-initialized successfully',
      data: {
        video_id: id,
        upload_url: uploadUrl,
        content_type: contentType,
        max_size_bytes: MAX_LIBRARY_UPLOAD_BYTES,
        status: updatedVideo.status,
        media_type: updatedVideo.media_type,
        thumbnail_url:
          updatedVideo.thumbnail_url ||
          (updatedVideo.media_type === MediaType.IMAGE
            ? updatedVideo.url
            : null)
            ? SojebStorage.url(
                updatedVideo.thumbnail_url ||
                  (updatedVideo.media_type === MediaType.IMAGE
                    ? updatedVideo.url
                    : null),
              )
            : null,
      },
    };
  }

  async completeUpload(id: string) {
    const video = await this.prisma.video.findUnique({ where: { id } });
    if (!video || !video.url) {
      throw new NotFoundException('Media item not found or invalid URL');
    }

    const tempPrefix = appConfig().storageUrl.tempVideo;
    const permanentPrefix = appConfig().storageUrl.video;

    if (video.url.startsWith(tempPrefix)) {
      const permanentKey = video.url.replace(tempPrefix, permanentPrefix);

      try {
        const moved = await SojebStorage.move(video.url, permanentKey);
        if (!moved) {
          throw new Error('Storage adapter could not move the file');
        }
      } catch (error) {
        const code = error?.code;
        if (code === 'NoSuchKey' || code === 'NotFound') {
          // A previous attempt may have moved the object before the database update failed.
          if (!(await SojebStorage.isExists(permanentKey))) {
            throw new BadRequestException(
              'Uploaded file is missing. Finish the file transfer before finalizing.',
            );
          }
        } else if (code === 'EntityTooLarge') {
          throw new BadRequestException('File size must be at most 5 GB.');
        } else {
          this.logger.error(
            `Storage move failed for media ${id} (${code ?? 'unknown'})`,
          );
          throw new ServiceUnavailableException(
            'Could not move uploaded file. Retry finalization.',
          );
        }
      }

      const { count } = await this.prisma.video.updateMany({
        where: { id, url: video.url, status: VideoStatus.UPLOADING },
        data: { url: permanentKey, status: VideoStatus.DRAFT },
      });

      const updatedVideo = await this.prisma.video.findUnique({ where: { id } });
      if (!updatedVideo || updatedVideo.url !== permanentKey) {
        throw new ConflictException('Upload changed during finalization.');
      }

      if (count) {
        await this.activityRepository.createActivity(
          'Media Upload Completed',
          `Media "${updatedVideo.title || 'Untitled'}" upload has been completed and is now in draft.`,
        );
      }

      return this.completedUploadResponse(updatedVideo);
    }

    return this.completedUploadResponse(video);
  }

  private completedUploadResponse(video: Prisma.VideoGetPayload<object>) {
    const rawThumb =
      video.thumbnail_url ||
      (video.media_type === MediaType.IMAGE ? video.url : null);

    return {
      success: true,
      message: 'Media upload completed successfully',
      data: {
        ...video,
        url: video.url ? SojebStorage.url(video.url) : null,
        thumbnail_url: rawThumb ? SojebStorage.url(rawThumb) : null,
      },
    };
  }

  async createCategory(createCategoryDto: CreateCategoryDto) {
    const category = await this.prisma.category.create({
      data: createCategoryDto,
    });

    await this.activityRepository.createActivity(
      'Category Created',
      `A new category "${category.title}" has been created.`,
    );

    return {
      success: true,
      message: 'Category created successfully',
      data: category,
    };
  }

  async findAllCategories() {
    const categories = await this.prisma.category.findMany({
      where: { deleted_at: null },
    });

    return {
      success: true,
      message: 'Categories found successfully',
      data: categories,
    };
  }

  async deleteCategory(id: string) {
    const category = await this.prisma.category.delete({
      where: { id },
    });

    await this.activityRepository.createActivity(
      'Category Deleted',
      `Category "${category.title}" has been deleted.`,
    );

    return {
      success: true,
      message: 'Category deleted successfully',
    };
  }

  async findAll(query: QueryLibraryDto) {
    const {
      page,
      limit,
      search,
      start_date,
      end_date,
      status,
      category_id,
      category_ids,
      type,
      media_type,
    } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.VideoWhereInput = {
      deleted_at: null,
    };

    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (status !== LibraryQueryStatus.ALL) {
      where.status = status as VideoStatus;
    }

    if (category_id) {
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : []),
        {
          OR: [
            { category_id },
            { categories: { some: { id: category_id } } },
          ],
        },
      ];
    }

    if (category_ids) {
      const ids = category_ids
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      if (ids.length > 0) {
        where.AND = [
          ...(Array.isArray(where.AND) ? where.AND : []),
          ...ids.map((cid) => ({
            OR: [
              { category_id: cid },
              { categories: { some: { id: cid } } },
            ],
          })),
        ];
      }
    }

    if (type) {
      where.type = type;
    }

    if (media_type) {
      where.media_type = media_type;
    }

    if (start_date && end_date) {
      where.created_at = {
        gte: start_date,
        lte: end_date,
      };
    }

    const videos = await this.prisma.video.findMany({
      select: {
        id: true,
        title: true,
        duration: true,
        created_at: true,
        url: true,
        thumbnail_url: true,
        type: true,
        visibility: true,
        status: true,
        media_type: true,
        category: {
          select: {
            id: true,
            title: true,
            group: true,
          },
        },
        categories: {
          select: {
            id: true,
            title: true,
            group: true,
          },
        },
      },
      where,
      orderBy: {
        created_at: 'desc',
      },
      skip,
      take: limit,
    });

    const total = await this.prisma.video.count({ where });

    const formattedVideos = videos.map((video) => {
      const rawThumb =
        video.thumbnail_url ||
        (video.media_type === MediaType.IMAGE ? video.url : null);
      return {
        id: video.id,
        title: video.title,
        duration: video.duration,
        created_at: video.created_at,
        status: video.status,
        media_type: video.media_type,
        url: video.url ? SojebStorage.url(video.url) : null,
        thumbnail_url: rawThumb ? SojebStorage.url(rawThumb) : null,
        category_id: video.category?.id ?? null,
        category: video.category?.title,
        categories: video.categories ?? [],
      };
    });

    return {
      success: true,
      message: 'Videos found successfully',
      data: formattedVideos,
      meta_data: {
        page,
        limit,
        total,
        search,
        filters: {
          type,
          status,
          category_id,
          start_date,
          end_date,
          media_type,
        },
      },
    };
  }

  async findOne(id: string) {
    const video = await this.prisma.video.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        duration: true,
        description: true,
        url: true,
        thumbnail_url: true,
        type: true,
        visibility: true,
        media_type: true,
        users: {
          select: {
            id: true,
            name: true,
            email: true,
            gender: true,
            date_of_birth: true,
          },
        },
        status: true,
        category: {
          select: {
            id: true,
            title: true,
            group: true,
          },
        },
        categories: {
          select: {
            id: true,
            title: true,
            group: true,
          },
        },
      },
    });

    if (video) {
      const rawThumb =
        video.thumbnail_url ||
        (video.media_type === MediaType.IMAGE ? video.url : null);
      video.url = video.url ? SojebStorage.url(video.url) : null;
      video.thumbnail_url = rawThumb ? SojebStorage.url(rawThumb) : null;
    }

    return {
      success: true,
      message: 'Video found successfully',
      data: video,
    };
  }

  async update(
    id: string,
    updateLibraryDto: UpdateLibraryDto,
    thumbnailFile?: Express.Multer.File,
  ) {
    const video = await this.prisma.video.findUnique({ where: { id } });
    if (!video) throw new Error('Video not found');

    if (video.status === VideoStatus.UPLOADING) {
      throw new Error(
        'Cannot update metadata while video is uploading. Please wait for upload to complete.',
      );
    }

    const data: any = { ...updateLibraryDto };

    // sanitize data: remove empty strings, 'null', or 'undefined'
    Object.keys(data).forEach((key) => {
      if (
        data[key] === '' ||
        data[key] === 'null' ||
        data[key] === 'undefined'
      ) {
        delete data[key];
      }
    });

    if (thumbnailFile) {
      // delete old thumbnail if exists
      if (video.thumbnail_url) {
        try {
          await SojebStorage.delete(video.thumbnail_url);
        } catch (e) {}
      }

      const thumbExtension = thumbnailFile.originalname.split('.').pop();
      const thumbKey = `${appConfig().storageUrl.thumbnail}${Date.now()}-${Math.random().toString(36).substring(7)}.${thumbExtension}`;
      await SojebStorage.put(
        thumbKey,
        thumbnailFile.buffer,
        thumbnailFile.mimetype,
      );
      data.thumbnail_url = thumbKey;
    }

    // remove thumbnail field from data as it's not a prisma field
    delete data.thumbnail;

    const user_ids = data.user_ids;
    delete data.user_ids;

    const category_ids: string[] | undefined = data.category_ids;
    delete data.category_ids;

    if (Array.isArray(category_ids)) {
      if (category_ids.length > 0) {
        const foundCategories = await this.prisma.category.findMany({
          where: { id: { in: category_ids } },
          select: { id: true },
        });
        const foundIds = new Set(foundCategories.map((c) => c.id));
        const missing = category_ids.filter((cid) => !foundIds.has(cid));
        if (missing.length > 0) {
          throw new BadRequestException(
            `Category ID(s) "${missing.join(', ')}" do not exist`,
          );
        }
        data.category_id = category_ids[0];
        data.categories = {
          set: category_ids.map((cid) => ({ id: cid })),
        };
      } else {
        data.category_id = null;
        data.categories = { set: [] };
      }
    } else if (data.category_id) {
      // Validate category_id if provided
      const categoryExists = await this.prisma.category.findUnique({
        where: { id: data.category_id },
      });
      if (!categoryExists) {
        throw new BadRequestException(
          `Category with ID "${data.category_id}" does not exist`,
        );
      }
      data.categories = {
        set: [{ id: data.category_id }],
      };
    }

    // Safely validate user_ids if provided
    let usersUpdate: any = undefined;
    if (Array.isArray(user_ids)) {
      const cleanIds = user_ids.filter(
        (uid: string) => uid && typeof uid === 'string' && uid.trim() !== '',
      );
      if (cleanIds.length > 0) {
        const existingUsers = await this.prisma.user.findMany({
          where: { id: { in: cleanIds }, deleted_at: null },
          select: { id: true },
        });
        const validIds = existingUsers.map((u) => u.id);
        usersUpdate = { set: validIds.map((id) => ({ id })) };
      } else {
        usersUpdate = { set: [] };
      }
    }

    await this.activityRepository.createActivity(
      'Media Updated',
      `Media "${video.title}" metadata has been updated.`,
    );
    const updatedVideo = await this.prisma.video.update({
      where: { id },
      data: {
        ...data,
        ...(usersUpdate ? { users: usersUpdate } : {}),
      },
      select: {
        id: true,
        title: true,
        duration: true,
        description: true,
        url: true,
        thumbnail_url: true,
        type: true,
        visibility: true,
        media_type: true,
        users: {
          select: {
            id: true,
            name: true,
            email: true,
            avatar: true,
          },
        },
        status: true,
        category: {
          select: {
            id: true,
            title: true,
            group: true,
          },
        },
        categories: {
          select: {
            id: true,
            title: true,
            group: true,
          },
        },
      },
    });

    // Send notifications if the media status transitioned to PUBLISHED and type is OTHER
    if (
      video.status !== VideoStatus.PUBLISHED &&
      updatedVideo.status === VideoStatus.PUBLISHED &&
      updatedVideo.type === VideoType.OTHER
    ) {
      const title = updatedVideo.title || 'Untitled';
      const mediaType = updatedVideo.media_type;
      const id = updatedVideo.id;

      if (updatedVideo.visibility === Visibility.PUBLIC) {
        const usersToNotify = await this.prisma.user.findMany({
          where: {
            deleted_at: null,
            type: 'user',
          },
          select: {
            id: true,
          },
        });

        for (const u of usersToNotify) {
          try {
            await this.notificationRepository.createNotification({
              receiver_id: u.id,
              title: 'New Library Content Published',
              description: `A new ${mediaType.toLowerCase()} titled "${title}" is now available.`,
              type: 'library',
              entity_id: id,
            });
          } catch (err) {
            console.error(`Failed to send notification to user ${u.id}:`, err);
          }
        }
      } else if (updatedVideo.visibility === Visibility.LISTED) {
        const userIdsToNotify = updatedVideo.users.map((u) => u.id);

        for (const uId of userIdsToNotify) {
          try {
            await this.notificationRepository.createNotification({
              receiver_id: uId,
              title: 'New Library Content Assigned',
              description: `A new ${mediaType.toLowerCase()} titled "${title}" has been assigned to you.`,
              type: 'library',
              entity_id: id,
            });
          } catch (err) {
            console.error(`Failed to send notification to user ${uId}:`, err);
          }
        }
      }
    }

    return {
      success: true,
      message: 'Media updated successfully',
      data: {
        ...updatedVideo,
        users: updatedVideo.users?.map((user) => ({
          ...user,
          avatar: user.avatar ? SojebStorage.url(user.avatar) : null,
        })),
        url: updatedVideo.url ? SojebStorage.url(updatedVideo.url) : null,
        thumbnail_url:
          updatedVideo.thumbnail_url ||
          (updatedVideo.media_type === MediaType.IMAGE
            ? updatedVideo.url
            : null)
            ? SojebStorage.url(
                updatedVideo.thumbnail_url ||
                  (updatedVideo.media_type === MediaType.IMAGE
                    ? updatedVideo.url
                    : null),
              )
            : null,
      },
    };
  }

  async remove(id: string) {
    const videoToDelete = await this.prisma.video.findUnique({
      where: { id },
    });

    if (!videoToDelete) throw new Error('Video not found');

    // 1. Delete video file
    if (videoToDelete.url) {
      try {
        await SojebStorage.delete(videoToDelete.url);
      } catch (e) {}
    }

    if (videoToDelete.thumbnail_url) {
      try {
        await SojebStorage.delete(videoToDelete.thumbnail_url);
      } catch (e) {}
    }

    const video = await this.prisma.video.delete({
      where: { id },
    });

    await this.activityRepository.createActivity(
      'Video Deleted',
      `Video "${videoToDelete.title}" and its associated files have been permanently deleted.`,
    );

    return {
      success: true,
      message: 'Video and associated files deleted successfully',
      data: video,
    };
  }

  // async addChapter(
  //   videoId: string,
  //   chapterData: CreateChapterDto,
  //   thumbnail?: Express.Multer.File,
  // ) {
  //   const video = await this.prisma.video.findUnique({
  //     where: { id: videoId },
  //   });
  //   if (!video) throw new Error('Video not found');
  //   if (video.status === VideoStatus.UPLOADING) {
  //     throw new Error('Cannot add chapters while video is uploading.');
  //   }

  //   await this.validateChapterOverlap(
  //     videoId,
  //     chapterData.start_time,
  //     chapterData.end_time,
  //   );

  //   let thumbnailUrl = null;
  //   if (thumbnail) {
  //     const thumbExtension = thumbnail.originalname.split('.').pop();
  //     thumbnailUrl = `${appConfig().storageUrl.thumbnail}${Date.now()}-${Math.random().toString(36).substring(7)}.${thumbExtension}`;
  //     await SojebStorage.put(
  //       thumbnailUrl,
  //       thumbnail.buffer,
  //       thumbnail.mimetype,
  //     );
  //   }

  //   const { thumbnail: _, ...rest } = chapterData;

  //   return {
  //     success: true,
  //     message: 'Chapter added successfully',
  //     data: await this.prisma.videoChapters.create({
  //       data: {
  //         ...rest,
  //         thumbnail_url: thumbnailUrl,
  //         video_id: videoId,
  //       },
  //     }),
  //   };
  // }

  // async updateChapter(
  //   chapterId: string,
  //   chapterData: UpdateChapterDtoLocal,
  //   thumbnail?: Express.Multer.File,
  // ) {
  //   const chapter = await this.prisma.videoChapters.findUnique({
  //     where: { id: chapterId },
  //     include: { video: true },
  //   });
  //   if (!chapter) throw new Error('Chapter not found');
  //   if (chapter.video?.status === VideoStatus.UPLOADING) {
  //     throw new Error('Cannot update chapters while video is uploading.');
  //   }

  //   await this.validateChapterOverlap(
  //     chapter.video_id,
  //     chapterData.start_time || chapter.start_time,
  //     chapterData.end_time || chapter.end_time,
  //     chapterId,
  //   );

  //   const data: any = { ...chapterData };

  //   if (thumbnail) {
  //     if (chapter.thumbnail_url) {
  //       try {
  //         await SojebStorage.delete(chapter.thumbnail_url);
  //       } catch (e) {}
  //     }
  //     const thumbExtension = thumbnail.originalname.split('.').pop();
  //     const thumbnailUrl = `${appConfig().storageUrl.thumbnail}${Date.now()}-${Math.random().toString(36).substring(7)}.${thumbExtension}`;
  //     await SojebStorage.put(
  //       thumbnailUrl,
  //       thumbnail.buffer,
  //       thumbnail.mimetype,
  //     );
  //     data.thumbnail_url = thumbnailUrl;
  //   }

  //   delete data.thumbnail;

  //   return {
  //     success: true,
  //     message: 'Chapter updated successfully',
  //     data: await this.prisma.videoChapters.update({
  //       where: { id: chapterId },
  //       data,
  //     }),
  //   };
  // }

  // async removeChapter(chapterId: string) {
  //   const chapter = await this.prisma.videoChapters.findUnique({
  //     where: { id: chapterId },
  //     include: { video: true },
  //   });
  //   if (!chapter) throw new Error('Chapter not found');
  //   if (chapter.video?.status === VideoStatus.UPLOADING) {
  //     throw new Error('Cannot remove chapters while video is uploading.');
  //   }

  //   // Delete chapter thumbnail
  //   if (chapter.thumbnail_url) {
  //     try {
  //       await SojebStorage.delete(chapter.thumbnail_url);
  //     } catch (e) {}
  //   }

  //   return {
  //     success: true,
  //     message: 'Chapter deleted successfully',
  //     data: await this.prisma.videoChapters.delete({
  //       where: { id: chapterId },
  //     }),
  //   };
  // }

  // async getChapters(videoId: string) {
  //   const chapters = await this.prisma.videoChapters.findMany({
  //     where: { video_id: videoId },
  //     orderBy: { start_time: 'asc' },
  //   });

  //   const formattedChapters = chapters.map((chapter) => ({
  //     ...chapter,
  //     thumbnail_url: chapter.thumbnail_url
  //       ? SojebStorage.url(chapter.thumbnail_url)
  //       : null,
  //   }));

  //   return {
  //     success: true,
  //     message: 'Chapters fetched successfully',
  //     data: formattedChapters,
  //   };
  // }

  // private async validateChapterOverlap(
  //   videoId: string,
  //   startTime: string,
  //   endTime: string,
  //   currentChapterId?: string,
  // ) {
  //   const chapters = await this.prisma.videoChapters.findMany({
  //     where: {
  //       video_id: videoId,
  //       id: currentChapterId ? { not: currentChapterId } : undefined,
  //     },
  //   });

  //   const newStart = this.timeToSeconds(startTime);
  //   const newEnd = this.timeToSeconds(endTime);

  //   for (const chapter of chapters) {
  //     const existingStart = this.timeToSeconds(chapter.start_time);
  //     const existingEnd = this.timeToSeconds(chapter.end_time);

  //     if (
  //       (newStart >= existingStart && newStart < existingEnd) ||
  //       (newEnd > existingStart && newEnd <= existingEnd) ||
  //       (newStart <= existingStart && newEnd >= existingEnd)
  //     ) {
  //       throw new Error('Chapter time overlaps with an existing chapter');
  //     }
  //   }
  // }

  // private timeToSeconds(time: string): number {
  //   const parts = time.split(':').map(Number);
  //   if (parts.length === 3) {
  //     return parts[0] * 3600 + parts[1] * 60 + parts[2];
  //   } else if (parts.length === 2) {
  //     return parts[0] * 60 + parts[1];
  //   }
  //   return Number(time);
  // }

  private getMediaTypeFromFilename(filename: string): MediaType {
    const extension = filename.split('.').pop()?.toLowerCase();
    const videoExtensions = ['mp4', 'mkv', 'mov', 'avi'];
    const imageExtensions = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
    const pdfExtensions = ['pdf'];

    if (extension && videoExtensions.includes(extension)) {
      return MediaType.VIDEO;
    } else if (extension && imageExtensions.includes(extension)) {
      return MediaType.IMAGE;
    } else if (extension && pdfExtensions.includes(extension)) {
      return MediaType.PDF;
    }
    return MediaType.VIDEO;
  }

  private getContentType(filename: string): string {
    const extension = filename.split('.').pop()?.toLowerCase();
    const mimeTypes = {
      mp4: 'video/mp4',
      mkv: 'video/x-matroska',
      mov: 'video/quicktime',
      avi: 'video/x-msvideo',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
      pdf: 'application/pdf',
    };
    return mimeTypes[extension] || 'application/octet-stream';
  }
}
