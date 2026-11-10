import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks(); // close the DB pool cleanly on SIGTERM (deploys)
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
