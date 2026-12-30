import { describe, it, expect } from 'vitest'
import {
  parseMarkdownFile,
  readFileAsText,
  ACCEPTED_EXTENSIONS,
} from '../skill-import-parser'

describe('parseMarkdownFile', () => {
  it('extracts name from H1 heading', () => {
    const md = '# My Awesome Skill\n\nSome description here.\n\n## Details\n- item'
    const result = parseMarkdownFile(md, 'anything.md')
    expect(result.name).toBe('My Awesome Skill')
  })

  it('falls back to filename when no H1 exists', () => {
    const md = 'Just some content without headings.'
    const result = parseMarkdownFile(md, 'react-best-practices.md')
    expect(result.name).toBe('React Best Practices')
  })

  it('handles kebab-case filenames', () => {
    const result = parseMarkdownFile('content', 'my-cool-skill.md')
    expect(result.name).toBe('My Cool Skill')
  })

  it('handles underscore filenames', () => {
    const result = parseMarkdownFile('content', 'docker_setup_guide.mdc')
    expect(result.name).toBe('Docker Setup Guide')
  })

  it('extracts name from frontmatter title', () => {
    const md = '---\ntitle: Frontmatter Title\n---\n\nBody content'
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.name).toBe('Frontmatter Title')
  })

  it('extracts name from frontmatter name field', () => {
    const md = '---\nname: "Quoted Name"\n---\n\nBody'
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.name).toBe('Quoted Name')
  })

  it('extracts description from first paragraph after H1', () => {
    const md = '# Title\n\nThis is the description paragraph.\n\n## Section\nMore content.'
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.description).toBe('This is the description paragraph.')
  })

  it('returns empty description when only headings follow H1', () => {
    const md = '# Title\n\n## Section\nContent'
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.description).toBe('')
  })

  it('limits description to 200 characters', () => {
    const longParagraph = 'A'.repeat(300)
    const md = `# Title\n\n${longParagraph}\n\n## End`
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.description.length).toBeLessThanOrEqual(200)
  })

  it('preserves frontmatter in canonical package content', () => {
    const md = '---\ntitle: Test\nalwaysApply: true\n---\n\n# Test\n\nBody'
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.content).toBe(md)
  })

  it('detects frontend category from React keywords', () => {
    const md = '# React Patterns\n\nBest practices for React component architecture with Tailwind CSS and JSX patterns.'
    const result = parseMarkdownFile(md, 'react-patterns.md')
    expect(result.category).toBe('frontend')
    expect(result.confidence).toBeGreaterThan(0)
  })

  it('detects backend category from Node.js keywords', () => {
    const md = '# API Guide\n\nBuild REST API endpoints with NestJS controllers, services, and middleware patterns.'
    const result = parseMarkdownFile(md, 'api-guide.md')
    expect(result.category).toBe('backend')
  })

  it('detects devops category from Docker/Kubernetes keywords', () => {
    const md = '# CI/CD Pipeline\n\nDocker and Kubernetes deployment with GitHub Actions pipeline and Terraform infrastructure.'
    const result = parseMarkdownFile(md, 'devops.md')
    expect(result.category).toBe('devops')
  })

  it('detects testing category', () => {
    const md = '# Testing Guide\n\nUnit test patterns with Vitest and Jest. E2E testing with Playwright. Coverage reports.'
    const result = parseMarkdownFile(md, 'testing.md')
    expect(result.category).toBe('testing')
  })

  it('detects security category', () => {
    const md = '# Auth Setup\n\nOAuth JWT authentication with RBAC authorization. CSRF and XSS protection.'
    const result = parseMarkdownFile(md, 'security.md')
    expect(result.category).toBe('security')
  })

  it('detects architecture category', () => {
    const md = '# Clean Architecture\n\nSOLID principles with domain-driven design patterns and hexagonal architecture boundaries.'
    const result = parseMarkdownFile(md, 'arch.md')
    expect(result.category).toBe('architecture')
  })

  it('detects mobile category', () => {
    const md = '# Mobile Guide\n\nReact Native and Flutter patterns for iOS and Android app store deployment.'
    const result = parseMarkdownFile(md, 'mobile.md')
    expect(result.category).toBe('mobile')
  })

  it('detects infrastructure category', () => {
    const md = '# Infra\n\nAWS setup with Redis caching, Postgres database, and Nginx reverse proxy monitoring.'
    const result = parseMarkdownFile(md, 'infra.md')
    expect(result.category).toBe('infrastructure')
  })

  it('detects documentation category', () => {
    const md = '# Documentation Rules\n\nREADME and API docs patterns with Swagger OpenAPI specification and JSDoc.'
    const result = parseMarkdownFile(md, 'docs.md')
    expect(result.category).toBe('documentation')
  })

  it('detects performance category', () => {
    const md = '# Performance\n\nOptimization with cache strategies, lazy loading, code splitting, and Lighthouse web vitals.'
    const result = parseMarkdownFile(md, 'perf.md')
    expect(result.category).toBe('performance')
  })

  it('detects code_review category', () => {
    const md = '# Code Review\n\nPull request review checklist with ESLint and Prettier code quality standards.'
    const result = parseMarkdownFile(md, 'review.md')
    expect(result.category).toBe('code_review')
  })

  it('detects fullstack category', () => {
    const md = '# Fullstack\n\nFull-stack monorepo with Turborepo architecture patterns.'
    const result = parseMarkdownFile(md, 'fullstack.md')
    expect(result.category).toBe('fullstack')
  })

  it('falls back to "other" when no keywords match', () => {
    const md = '# Random Stuff\n\nThis is about cooking recipes and gardening tips.'
    const result = parseMarkdownFile(md, 'random.md')
    expect(result.category).toBe('other')
    expect(result.confidence).toBe(0)
  })

  it('confidence is capped at 1', () => {
    const md = '# React\n\n' + 'react component jsx tsx tailwind css html dom browser vite webpack sass '.repeat(5)
    const result = parseMarkdownFile(md, 'react.md')
    expect(result.confidence).toBeLessThanOrEqual(1)
  })

  it('sets scope to personal by default', () => {
    const result = parseMarkdownFile('# Test', 'test.md')
    expect(result.scope).toBe('personal')
  })

  it('preserves fileName in result', () => {
    const result = parseMarkdownFile('# Test', 'my-file.md')
    expect(result.fileName).toBe('my-file.md')
  })

  it('handles empty content gracefully', () => {
    const result = parseMarkdownFile('', 'empty.md')
    expect(result.name).toBe('Empty')
    expect(result.description).toBe('')
    expect(result.content).toBe('')
    expect(result.category).toBe('other')
  })

  it('handles content with only frontmatter', () => {
    const md = '---\ntitle: Only Frontmatter\n---'
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.name).toBe('Only Frontmatter')
  })

  it('skips list items when extracting description', () => {
    const md = '# Title\n\n- item 1\n- item 2\n\nParagraph after list.'
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.description).toBe('')
  })

  it('skips code blocks when extracting description', () => {
    const md = '# Title\n\n```js\ncode here\n```\n\nParagraph.'
    const result = parseMarkdownFile(md, 'file.md')
    expect(result.description).toBe('')
  })
})

describe('readFileAsText', () => {
  it('reads a File object as text', async () => {
    const file = new File(['hello world'], 'test.md', { type: 'text/markdown' })
    const text = await readFileAsText(file)
    expect(text).toBe('hello world')
  })

  it('reads a File with unicode content', async () => {
    const file = new File(['# Título com Acentuação'], 'unicode.md', { type: 'text/markdown' })
    const text = await readFileAsText(file)
    expect(text).toBe('# Título com Acentuação')
  })
})

describe('ACCEPTED_EXTENSIONS', () => {
  it('includes common markdown extensions', () => {
    expect(ACCEPTED_EXTENSIONS).toContain('.md')
    expect(ACCEPTED_EXTENSIONS).toContain('.mdc')
    expect(ACCEPTED_EXTENSIONS).toContain('.txt')
    expect(ACCEPTED_EXTENSIONS).toContain('.markdown')
  })
})
