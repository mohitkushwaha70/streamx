-- Recover original video URLs from verified backup
-- ID 2: penguins of medagascar
UPDATE app_content SET data = REPLACE(data, '"video_url":"https://huggingface.co/datasets/mohit8287kushwaha/Mohit8287kushwahaStreamxvedios/resolve/main/1080p.mp4?download=true"', '"video_url":"https://rumble.com/hls-vod/zfi70vgIVEA/playlist.m3u8"') WHERE id = 2;
UPDATE app_content SET data = REPLACE(data, '"video_type":"mp4"', '"video_type":"m3u8"') WHERE id = 2;

-- ID 3: avenger age of ultron
UPDATE app_content SET data = REPLACE(data, '"video_url":"https://huggingface.co/datasets/mohit8287kushwaha/Mohit8287kushwahaStreamxvedios/resolve/main/1080p.mp4?download=true"', '"video_url":"https://rumble.com/hls-vod/UQ0cBb9J2q0/playlist.m3u8"') WHERE id = 3;
UPDATE app_content SET data = REPLACE(data, '"video_type":"mp4"', '"video_type":"m3u8"') WHERE id = 3;

-- ID 4: jumanji the next level
UPDATE app_content SET data = REPLACE(data, '"video_url":"https://huggingface.co/datasets/mohit8287kushwaha/Mohit8287kushwahaStreamxvedios/resolve/main/1080p.mp4?download=true"', '"video_url":"https://rumble.com/hls-vod/5tDCuv-JYeA/playlist.m3u8"') WHERE id = 4;
UPDATE app_content SET data = REPLACE(data, '"video_type":"mp4"', '"video_type":"m3u8"') WHERE id = 4;

-- ID 5: jumanji welcome to the jungle
UPDATE app_content SET data = REPLACE(data, '"video_url":"https://huggingface.co/datasets/mohit8287kushwaha/Mohit8287kushwahaStreamxvedios/resolve/main/1080p.mp4?download=true"', '"video_url":"https://rumble.com/hls-vod/_YhRHCg5FAY/playlist.m3u8"') WHERE id = 5;
UPDATE app_content SET data = REPLACE(data, '"video_type":"mp4"', '"video_type":"m3u8"') WHERE id = 5;

-- ID 6: Docter Strange 2
UPDATE app_content SET data = REPLACE(data, '"video_url":"https://huggingface.co/datasets/mohit8287kushwaha/Mohit8287kushwahaStreamxvedios/resolve/main/1080p.mp4?download=true"', '"video_url":"https://rumble.com/hls-vod/RhHsWHmcGHo/playlist.m3u8"') WHERE id = 6;
UPDATE app_content SET data = REPLACE(data, '"video_type":"mp4"', '"video_type":"m3u8"') WHERE id = 6;

-- ID 7: pretam or petro
UPDATE app_content SET data = REPLACE(data, '"video_url":"https://huggingface.co/datasets/mohit8287kushwaha/Mohit8287kushwahaStreamxvedios/resolve/main/1080p.mp4?download=true"', '"video_url":"https://rumble.com/hls-vod/GKxF4sz4RYQ/playlist.m3u8"') WHERE id = 7;
UPDATE app_content SET data = REPLACE(data, '"video_type":"mp4"', '"video_type":"m3u8"') WHERE id = 7;

-- ID 8: Updated-1787911302487 (deleted: true)
UPDATE app_content SET data = REPLACE(data, '"video_url":"https://huggingface.co/datasets/mohit8287kushwaha/Mohit8287kushwahaStreamxvedios/resolve/main/1080p.mp4?download=true"', '"video_url":"https://e.com/a.mp4"') WHERE id = 8;

-- ID 9: EpTest (deleted: true)
UPDATE app_content SET data = REPLACE(data, '"video_url":"https://huggingface.co/datasets/mohit8287kushwaha/Mohit8287kushwahaStreamxvedios/resolve/main/1080p.mp4?download=true"', '"video_url":"https://e.com/s.m3u8"') WHERE id = 9;

-- ID 1: TYPHOON NORUDA (unchanged, already correct)
-- ID 10: Avengers Doomsday (new addition, unchanged)