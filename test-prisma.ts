import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

async function main() {
    const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
    const prisma = new PrismaClient({ adapter });
    
    await prisma.$connect();
    
    console.log('prisma.user type:', typeof (prisma as any).user);
    console.log('prisma keys:', Object.getOwnPropertyNames(prisma).join(', '));
    
    try {
        const users = await prisma.user.findMany();
        console.log('Users count:', users.length);
        const sessions = await prisma.session.findMany();
        console.log('Sessions count:', sessions.length);
        const accounts = await prisma.account.findMany();
        console.log('Accounts count:', accounts.length);
    } catch (e) {
        console.error('Query error:', e);
    } finally {
        await prisma.$disconnect();
    }
}

main().catch(console.error);
