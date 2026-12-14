/** How the film is rendered: H.264 a browser plays anywhere, near-lossless frames so the dark gradients stay smooth. */
import { Config } from "@remotion/cli/config";

Config.setCodec("h264");
Config.setPixelFormat("yuv420p");
Config.setColorSpace("bt709");
Config.setVideoImageFormat("jpeg");
Config.setJpegQuality(97);
Config.setCrf(20);
Config.setX264Preset("slow");
Config.setAudioCodec("aac");
Config.setAudioBitrate("192k");
Config.setConcurrency(3);
Config.setOverwriteOutput(true);
